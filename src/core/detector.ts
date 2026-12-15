import type { SceneSettings } from './config';
import type { DetectionRect } from './tracker';

export interface DetectorOutput {
  detections: DetectionRect[];
  /** Reusable internal grayscale ROI view (do not mutate externally). */
  roiGray: Uint8Array;
  /** Reusable internal binary foreground mask view (0 = bg/shadow, 255 = foreground). */
  roiMask: Uint8Array;
  roiWidth: number;
  roiHeight: number;
  roiY1Analysis: number;
  roiY2Analysis: number;
  foregroundPixelCount: number;
  shadowPixelCount: number;
  roiPixelCount: number;
  reinitialized: boolean;
}

/**
 * Adaptive Single-Gaussian Background Subtractor (browser-native approximation).
 *
 * Algorithm details (explicitly NOT OpenCV multi-modal MOG2):
 * - Maintains a single running per-pixel Gaussian model (mean luminance + variance)
 *   plus running RGB channel means inside the configured ROI.
 * - Uses a fast warm-up learning rate during initial frames, then adapts background
 *   pixels with alpha = max(0.002, 1 / history) and heavily damped adaptation
 *   (alpha * 0.05) on foreground pixels to reduce slow-traffic burn-in.
 * - Optional chromaticity + luminance-ratio shadow suppression: pixels moderately
 *   darker than the background (0.50 <= val / bgMean <= 0.90) whose normalized RGB
 *   color stays close to the background surface color are classified as shadows
 *   and excluded from foreground detections.
 * - Noise reduction applies 3x3 morphological opening (erode -> dilate) followed by
 *   3x3 closing (dilate -> erode) to remove speckle noise and bridge vehicle parts.
 * - All working typed arrays are pre-allocated per ROI geometry so steady-state
 *   detect() performs zero typed-array allocations per frame.
 */
export class AdaptiveGaussianBackgroundSubtractor {
  private frameWidth = 0;
  private frameHeight = 0;
  private roiY1 = 0;
  private roiY2 = 0;
  private frameCount = 0;

  // Pre-allocated per-ROI model and scratch buffers (zero per-frame allocations)
  private roiGray: Uint8Array = new Uint8Array(0);
  private bgMean: Float32Array = new Float32Array(0);
  private bgVar: Float32Array = new Float32Array(0);
  private bgR: Float32Array = new Float32Array(0);
  private bgG: Float32Array = new Float32Array(0);
  private bgB: Float32Array = new Float32Array(0);

  private rawMask: Uint8Array = new Uint8Array(0);
  private tempMask: Uint8Array = new Uint8Array(0);
  private cleanMask: Uint8Array = new Uint8Array(0);
  private visited: Uint8Array = new Uint8Array(0);
  private queue: Int32Array = new Int32Array(0);

  public reset(): void {
    this.frameCount = 0;
    this.frameWidth = 0;
    this.frameHeight = 0;
    this.roiY1 = 0;
    this.roiY2 = 0;
    this.cleanMask.fill(0);
    this.rawMask.fill(0);
  }

  public getFrameCount(): number {
    return this.frameCount;
  }

  private ensureBuffers(
    frameWidth: number,
    frameHeight: number,
    roiY1: number,
    roiY2: number,
  ): boolean {
    const roiH = Math.max(1, roiY2 - roiY1);
    const size = frameWidth * roiH;

    if (
      this.frameWidth === frameWidth &&
      this.frameHeight === frameHeight &&
      this.roiY1 === roiY1 &&
      this.roiY2 === roiY2 &&
      this.bgMean.length === size
    ) {
      return false;
    }

    this.frameWidth = frameWidth;
    this.frameHeight = frameHeight;
    this.roiY1 = roiY1;
    this.roiY2 = roiY2;

    this.roiGray = new Uint8Array(size);
    this.bgMean = new Float32Array(size);
    this.bgVar = new Float32Array(size);
    this.bgR = new Float32Array(size);
    this.bgG = new Float32Array(size);
    this.bgB = new Float32Array(size);

    this.rawMask = new Uint8Array(size);
    this.tempMask = new Uint8Array(size);
    this.cleanMask = new Uint8Array(size);
    this.visited = new Uint8Array(size);
    this.queue = new Int32Array(size);
    this.frameCount = 0;
    return true;
  }

  /**
   * Processes one RGBA analysis frame and returns detected bounding boxes
   * scaled to output dimensions (relative to ROI top), plus foreground & shadow
   * pixel statistics inside the ROI.
   */
  public detect(
    rgba: Uint8ClampedArray,
    frameWidth: number,
    frameHeight: number,
    settings: SceneSettings,
    outputWidth: number,
    outputHeight: number,
  ): DetectorOutput {
    const safeStart = Math.max(0, Math.min(0.95, settings.roiStart));
    const safeEnd = Math.max(safeStart + 0.05, Math.min(1, settings.roiEnd));

    const roiY1 = Math.max(
      0,
      Math.min(frameHeight - 2, Math.floor(frameHeight * safeStart)),
    );
    const roiY2 = Math.max(
      roiY1 + 2,
      Math.min(frameHeight, Math.floor(frameHeight * safeEnd)),
    );
    const roiH = roiY2 - roiY1;
    const roiSize = frameWidth * roiH;

    const reinitialized = this.ensureBuffers(
      frameWidth,
      frameHeight,
      roiY1,
      roiY2,
    );

    const roiGray = this.roiGray;
    const bgMean = this.bgMean;
    const bgVar = this.bgVar;
    const bgR = this.bgR;
    const bgG = this.bgG;
    const bgB = this.bgB;

    // Convert ROI RGBA to BT.601 grayscale
    for (let y = 0; y < roiH; y++) {
      const srcRowOffset = (roiY1 + y) * frameWidth * 4;
      const dstRowOffset = y * frameWidth;
      for (let x = 0; x < frameWidth; x++) {
        const p = srcRowOffset + x * 4;
        roiGray[dstRowOffset + x] = Math.round(
          0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2],
        );
      }
    }

    this.frameCount += 1;

    // Seed single-Gaussian background model on the first frame after init/reset/ROI change
    if (this.frameCount === 1) {
      for (let y = 0; y < roiH; y++) {
        const srcRowOffset = (roiY1 + y) * frameWidth * 4;
        const dstRowOffset = y * frameWidth;
        for (let x = 0; x < frameWidth; x++) {
          const idx = dstRowOffset + x;
          const p = srcRowOffset + x * 4;
          bgMean[idx] = roiGray[idx];
          bgVar[idx] = 225; // initial variance ~ 15^2
          bgR[idx] = rgba[p];
          bgG[idx] = rgba[p + 1];
          bgB[idx] = rgba[p + 2];
        }
      }
      this.cleanMask.fill(0);
      return {
        detections: [],
        roiGray,
        roiMask: this.cleanMask,
        roiWidth: frameWidth,
        roiHeight: roiH,
        roiY1Analysis: roiY1,
        roiY2Analysis: roiY2,
        foregroundPixelCount: 0,
        shadowPixelCount: 0,
        roiPixelCount: roiSize,
        reinitialized: true,
      };
    }

    const history = Math.max(20, settings.history);
    const alpha =
      this.frameCount <= 12 ? 0.12 : Math.max(0.002, 1 / history);

    const minDeltaSq =
      settings.mode === 'NIGHT'
        ? Math.max(320, settings.varThreshold * 5.2)
        : Math.max(260, settings.varThreshold * 11.5);

    const detectShadows = settings.detectShadows !== false;
    const rawMask = this.rawMask;
    let shadowPixelCount = 0;

    for (let y = 0; y < roiH; y++) {
      const srcRowOffset = (roiY1 + y) * frameWidth * 4;
      const dstRowOffset = y * frameWidth;

      for (let x = 0; x < frameWidth; x++) {
        const i = dstRowOffset + x;
        const val = roiGray[i];
        const mean = bgMean[i];
        const diff = val - mean;
        const diffSq = diff * diff;
        const adaptiveThresh = Math.max(minDeltaSq, bgVar[i] * 2.4);

        if (diffSq > adaptiveThresh) {
          let isShadow = false;

          // Chromaticity + luminance-ratio shadow check (darkening with preserved hue)
          if (detectShadows && diff < 0 && mean > 35) {
            const lumRatio = val / mean;
            if (lumRatio >= 0.5 && lumRatio <= 0.9) {
              const p = srcRowOffset + x * 4;
              const r = rgba[p];
              const g = rgba[p + 1];
              const b = rgba[p + 2];
              const expR = bgR[i] * lumRatio;
              const expG = bgG[i] * lumRatio;
              const expB = bgB[i] * lumRatio;
              const chromaErr =
                Math.abs(r - expR) + Math.abs(g - expG) + Math.abs(b - expB);
              if (chromaErr < 22) {
                isShadow = true;
              }
            }
          }

          if (isShadow) {
            rawMask[i] = 0;
            shadowPixelCount += 1;
            // Very gentle update on shadows so background stays stable
            bgMean[i] += alpha * 0.1 * diff;
          } else {
            rawMask[i] = 255;
            // Strongly damped adaptation on foreground to avoid slow-vehicle burn-in
            bgMean[i] += alpha * 0.05 * diff;
          }
        } else {
          rawMask[i] = 0;
          const p = srcRowOffset + x * 4;
          bgMean[i] += alpha * diff;
          bgR[i] += alpha * (rgba[p] - bgR[i]);
          bgG[i] += alpha * (rgba[p + 1] - bgG[i]);
          bgB[i] += alpha * (rgba[p + 2] - bgB[i]);
          const nextVar = (1 - alpha) * bgVar[i] + alpha * diffSq;
          bgVar[i] = Math.max(64, Math.min(2500, nextVar));
        }
      }
    }

    // Morphological Opening (erode -> dilate) strips speckle noise
    this.erode3x3(rawMask, this.tempMask, frameWidth, roiH);
    this.dilate3x3(this.tempMask, this.cleanMask, frameWidth, roiH);
    // Morphological Closing (dilate -> erode) bridges fragmented vehicle regions
    this.dilate3x3(this.cleanMask, this.tempMask, frameWidth, roiH);
    this.erode3x3(this.tempMask, this.cleanMask, frameWidth, roiH);

    let foregroundPixelCount = 0;
    const cleanMask = this.cleanMask;
    for (let i = 0; i < roiSize; i++) {
      if (cleanMask[i] > 0) foregroundPixelCount += 1;
    }

    const detections = this.extractBoundingBoxes(
      cleanMask,
      frameWidth,
      roiH,
      settings,
      outputWidth / frameWidth,
      outputHeight / frameHeight,
    );

    return {
      detections,
      roiGray,
      roiMask: cleanMask,
      roiWidth: frameWidth,
      roiHeight: roiH,
      roiY1Analysis: roiY1,
      roiY2Analysis: roiY2,
      foregroundPixelCount,
      shadowPixelCount,
      roiPixelCount: roiSize,
      reinitialized,
    };
  }

  private erode3x3(src: Uint8Array, dst: Uint8Array, w: number, h: number): void {
    dst.fill(0);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        if (
          src[idx] &&
          src[idx - 1] &&
          src[idx + 1] &&
          src[idx - w] &&
          src[idx + w]
        ) {
          dst[idx] = 255;
        }
      }
    }
  }

  private dilate3x3(src: Uint8Array, dst: Uint8Array, w: number, h: number): void {
    dst.fill(0);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        if (
          src[idx] ||
          src[idx - 1] ||
          src[idx + 1] ||
          src[idx - w] ||
          src[idx + w] ||
          src[idx - w - 1] ||
          src[idx - w + 1] ||
          src[idx + w - 1] ||
          src[idx + w + 1]
        ) {
          dst[idx] = 255;
        }
      }
    }
  }

  private extractBoundingBoxes(
    mask: Uint8Array,
    w: number,
    h: number,
    settings: SceneSettings,
    scaleX: number,
    scaleY: number,
  ): DetectionRect[] {
    const visited = this.visited;
    visited.fill(0);
    const queue = this.queue;
    const roiArea = w * h;
    const minArea = Math.max(4, settings.minAreaRatio * roiArea);
    const maxArea = 0.4 * roiArea;
    const detections: DetectionRect[] = [];

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const startIdx = y * w + x;
        if (mask[startIdx] === 0 || visited[startIdx] === 1) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = startIdx;
        visited[startIdx] = 1;

        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        let area = 0;

        while (head < tail) {
          const cur = queue[head++];
          const cy = Math.floor(cur / w);
          const cx = cur - cy * w;
          area += 1;

          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          if (cx > 0) {
            const n = cur - 1;
            if (mask[n] !== 0 && visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
          if (cx + 1 < w) {
            const n = cur + 1;
            if (mask[n] !== 0 && visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
          if (cy > 0) {
            const n = cur - w;
            if (mask[n] !== 0 && visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
          if (cy + 1 < h) {
            const n = cur + w;
            if (mask[n] !== 0 && visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
        }

        if (area < minArea || area > maxArea) continue;
        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        if (bw < 2 || bh < 2) continue;

        const ar = bw / bh;
        if (ar < 0.2 || ar > settings.arMax) continue;

        detections.push({
          x: Math.round(minX * scaleX),
          y: Math.round(minY * scaleY),
          w: Math.round(bw * scaleX),
          h: Math.round(bh * scaleY),
          area: Math.round(area * scaleX * scaleY),
        });
      }
    }

    return detections;
  }
}

// Preserve backwards-compatible symbol name
export { AdaptiveGaussianBackgroundSubtractor as BackgroundSubtractorDetector };

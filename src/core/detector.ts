import type { SceneSettings } from './config';
import type { DetectionRect } from './tracker';

export interface DetectorOutput {
  detections: DetectionRect[];
  roiGray: Uint8Array;
  roiMask: Uint8Array;
  roiWidth: number;
  roiHeight: number;
  roiY1Analysis: number;
  roiY2Analysis: number;
}

/**
 * Adaptive Background Subtractor (MOG2-style running Gaussian model) with
 * morphological opening/closing and connected-component bounding-box
 * extraction restricted to the configured Region of Interest (ROI).
 */
export class BackgroundSubtractorDetector {
  private width = 0;
  private roiY1 = 0;
  private roiY2 = 0;
  private bgMean: Float32Array = new Float32Array(0);
  private bgVar: Float32Array = new Float32Array(0);
  private frameCount = 0;

  // Reusable scratch buffers to keep per-frame allocations minimal
  private rawMask: Uint8Array = new Uint8Array(0);
  private tempMask: Uint8Array = new Uint8Array(0);
  private cleanMask: Uint8Array = new Uint8Array(0);
  private visited: Uint8Array = new Uint8Array(0);
  private queue: Int32Array = new Int32Array(0);

  public reset(): void {
    this.frameCount = 0;
    this.width = 0;
    this.roiY1 = 0;
    this.roiY2 = 0;
  }

  private ensureBuffers(width: number, roiY1: number, roiY2: number): void {
    const roiH = Math.max(1, roiY2 - roiY1);
    if (
      this.width === width &&
      this.roiY1 === roiY1 &&
      this.roiY2 === roiY2 &&
      this.bgMean.length === width * roiH
    ) {
      return;
    }

    const size = width * roiH;
    this.width = width;
    this.roiY1 = roiY1;
    this.roiY2 = roiY2;
    this.bgMean = new Float32Array(size);
    this.bgVar = new Float32Array(size);
    this.rawMask = new Uint8Array(size);
    this.tempMask = new Uint8Array(size);
    this.cleanMask = new Uint8Array(size);
    this.visited = new Uint8Array(size);
    this.queue = new Int32Array(size);
    this.frameCount = 0;
  }

  /**
   * Processes one RGBA analysis frame and returns detected bounding boxes
   * scaled to the target output dimensions (e.g. 1280x720) relative to ROI top.
   */
  public detect(
    rgba: Uint8ClampedArray,
    frameWidth: number,
    frameHeight: number,
    settings: SceneSettings,
    outputWidth: number,
    outputHeight: number,
  ): DetectorOutput {
    const roiY1 = Math.max(
      0,
      Math.min(frameHeight - 2, Math.floor(frameHeight * settings.roiStart)),
    );
    const roiY2 = Math.max(
      roiY1 + 2,
      Math.min(frameHeight, Math.floor(frameHeight * settings.roiEnd)),
    );
    const roiH = roiY2 - roiY1;
    const roiSize = frameWidth * roiH;

    this.ensureBuffers(frameWidth, roiY1, roiY2);

    const roiGray = new Uint8Array(roiSize);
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

    // Seed background model on first frame
    if (this.frameCount === 1) {
      for (let i = 0; i < roiSize; i++) {
        this.bgMean[i] = roiGray[i];
        this.bgVar[i] = 225; // initial variance ~ 15^2
      }
      this.cleanMask.fill(0);
      return {
        detections: [],
        roiGray,
        roiMask: new Uint8Array(this.cleanMask),
        roiWidth: frameWidth,
        roiHeight: roiH,
        roiY1Analysis: roiY1,
        roiY2Analysis: roiY2,
      };
    }

    // Adaptive learning rate inspired by OpenCV MOG2 history parameter
    const history = Math.max(20, settings.history);
    const alpha =
      this.frameCount < 15 ? 0.15 : Math.max(0.002, 1 / history);

    // Map OpenCV varThreshold (e.g. 25 for DAY, 80 for NIGHT) to intensity delta
    // squared threshold relative to local variance.
    const minDeltaSq =
      settings.mode === 'NIGHT'
        ? Math.max(320, settings.varThreshold * 5.2)
        : Math.max(260, settings.varThreshold * 11.5);

    const rawMask = this.rawMask;
    const bgMean = this.bgMean;
    const bgVar = this.bgVar;

    for (let i = 0; i < roiSize; i++) {
      const val = roiGray[i];
      const diff = val - bgMean[i];
      const diffSq = diff * diff;
      const adaptiveThresh = Math.max(minDeltaSq, bgVar[i] * 2.4);

      if (diffSq > adaptiveThresh) {
        rawMask[i] = 255;
        // Slowly adapt foreground pixels so stopped/passing traffic doesn't burn in immediately
        bgMean[i] += alpha * 0.15 * diff;
      } else {
        rawMask[i] = 0;
        bgMean[i] += alpha * diff;
        const nextVar = (1 - alpha) * bgVar[i] + alpha * diffSq;
        bgVar[i] = Math.max(64, Math.min(2500, nextVar));
      }
    }

    // Morphological Opening (3x3 erode -> 3x3 dilate) to remove sensor noise
    this.erode3x3(rawMask, this.tempMask, frameWidth, roiH);
    this.dilate3x3(this.tempMask, this.cleanMask, frameWidth, roiH);
    // Light dilation + erosion (closing) merges vehicle headlights/body blobs cleanly
    this.dilate3x3(this.cleanMask, this.tempMask, frameWidth, roiH);
    this.erode3x3(this.tempMask, this.cleanMask, frameWidth, roiH);

    // Extract connected components & filter by area and aspect ratio
    const detections = this.extractBoundingBoxes(
      this.cleanMask,
      frameWidth,
      roiH,
      settings,
      outputWidth / frameWidth,
      outputHeight / frameHeight,
    );

    return {
      detections,
      roiGray,
      roiMask: new Uint8Array(this.cleanMask),
      roiWidth: frameWidth,
      roiHeight: roiH,
      roiY1Analysis: roiY1,
      roiY2Analysis: roiY2,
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
    const minArea = settings.minAreaRatio * roiArea;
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

          // 4-connected neighbors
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

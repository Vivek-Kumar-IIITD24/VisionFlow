import type { ModelPreprocessingSpec } from './modelManifest';

export interface PreprocessOutput {
  /** Reused Float32Array in NCHW layout [1, 3, inputHeight, inputWidth]. */
  tensorData: Float32Array;
  dims: [1, 3, number, number];
  /** Scale factor applied uniformly to both source width and height. */
  ratio: number;
  resizedWidth: number;
  resizedHeight: number;
  sourceWidth: number;
  sourceHeight: number;
  inputWidth: number;
  inputHeight: number;
  padX: number;
  padY: number;
}

/**
 * Pure, DOM-independent YOLOX letterbox + NCHW tensor preprocessor operating
 * directly on an RGBA pixel buffer (Uint8ClampedArray / Uint8Array).
 *
 * Implements the exact verified Megvii YOLOX `preproc()` pipeline:
 *  - Uniform aspect-ratio-preserving scale r = min(targetH / srcH, targetW / srcW)
 *  - Bilinear resize into resizedW x resizedH
 *  - Top-left (or centered if specified) placement on a padValue (114) canvas
 *  - Channel ordering per manifest ('BGR' for official Megvii YOLOX-Tiny)
 *  - Raw [0, 255] float32 values (or [0, 1] only if normalizeToUnit is true)
 *  - NCHW planar tensor layout [1, 3, targetH, targetW]
 */
export function preprocessRgbaBuffer(
  rgba: Uint8ClampedArray | Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  spec: ModelPreprocessingSpec,
  reusableOutput?: Float32Array,
): PreprocessOutput {
  const targetW = spec.inputWidth;
  const targetH = spec.inputHeight;
  const planeSize = targetW * targetH;
  const totalLen = 3 * planeSize;
  const out =
    reusableOutput && reusableOutput.length === totalLen
      ? reusableOutput
      : new Float32Array(totalLen);

  const scaleFactor = spec.normalizeToUnit ? 1 / 255 : 1;
  const padVal = spec.padValue * scaleFactor;
  out.fill(padVal);

  const ratio = Math.min(targetH / sourceHeight, targetW / sourceWidth);
  const resizedW = Math.max(1, Math.min(targetW, Math.floor(sourceWidth * ratio)));
  const resizedH = Math.max(1, Math.min(targetH, Math.floor(sourceHeight * ratio)));

  const padX =
    spec.letterboxAlignment === 'center'
      ? Math.floor((targetW - resizedW) / 2)
      : 0;
  const padY =
    spec.letterboxAlignment === 'center'
      ? Math.floor((targetH - resizedH) / 2)
      : 0;

  const isBgr = spec.channelOrder === 'BGR';
  const ch0Offset = 0;
  const ch1Offset = planeSize;
  const ch2Offset = planeSize * 2;

  const invRatio = 1 / ratio;
  const maxSrcX = sourceWidth - 1;
  const maxSrcY = sourceHeight - 1;

  for (let dy = 0; dy < resizedH; dy++) {
    const srcYf = Math.min(maxSrcY, Math.max(0, (dy + 0.5) * invRatio - 0.5));
    const y0 = Math.floor(srcYf);
    const y1 = Math.min(maxSrcY, y0 + 1);
    const wy = srcYf - y0;
    const wy0 = 1 - wy;

    const dstRow = (dy + padY) * targetW + padX;
    const srcRow0 = y0 * sourceWidth;
    const srcRow1 = y1 * sourceWidth;

    for (let dx = 0; dx < resizedW; dx++) {
      const srcXf = Math.min(maxSrcX, Math.max(0, (dx + 0.5) * invRatio - 0.5));
      const x0 = Math.floor(srcXf);
      const x1 = Math.min(maxSrcX, x0 + 1);
      const wx = srcXf - x0;
      const wx0 = 1 - wx;

      const w00 = wx0 * wy0;
      const w10 = wx * wy0;
      const w01 = wx0 * wy;
      const w11 = wx * wy;

      const p00 = (srcRow0 + x0) * 4;
      const p10 = (srcRow0 + x1) * 4;
      const p01 = (srcRow1 + x0) * 4;
      const p11 = (srcRow1 + x1) * 4;

      const r =
        (rgba[p00] * w00 +
          rgba[p10] * w10 +
          rgba[p01] * w01 +
          rgba[p11] * w11) *
        scaleFactor;
      const g =
        (rgba[p00 + 1] * w00 +
          rgba[p10 + 1] * w10 +
          rgba[p01 + 1] * w01 +
          rgba[p11 + 1] * w11) *
        scaleFactor;
      const b =
        (rgba[p00 + 2] * w00 +
          rgba[p10 + 2] * w10 +
          rgba[p01 + 2] * w01 +
          rgba[p11 + 2] * w11) *
        scaleFactor;

      const dstIdx = dstRow + dx;
      if (isBgr) {
        out[ch0Offset + dstIdx] = b;
        out[ch1Offset + dstIdx] = g;
        out[ch2Offset + dstIdx] = r;
      } else {
        out[ch0Offset + dstIdx] = r;
        out[ch1Offset + dstIdx] = g;
        out[ch2Offset + dstIdx] = b;
      }
    }
  }

  return {
    tensorData: out,
    dims: [1, 3, targetH, targetW],
    ratio,
    resizedWidth: resizedW,
    resizedHeight: resizedH,
    sourceWidth,
    sourceHeight,
    inputWidth: targetW,
    inputHeight: targetH,
    padX,
    padY,
  };
}

/**
 * Converts an already letterboxed RGBA pixel array (exact targetW x targetH)
 * into planar NCHW Float32Array in BGR or RGB order without resizing.
 */
export function packLetterboxedRgbaToNchw(
  rgba: Uint8ClampedArray | Uint8Array,
  targetW: number,
  targetH: number,
  spec: ModelPreprocessingSpec,
  reusableOutput?: Float32Array,
): Float32Array {
  const planeSize = targetW * targetH;
  const totalLen = 3 * planeSize;
  const out =
    reusableOutput && reusableOutput.length === totalLen
      ? reusableOutput
      : new Float32Array(totalLen);

  const scaleFactor = spec.normalizeToUnit ? 1 / 255 : 1;
  const isBgr = spec.channelOrder === 'BGR';
  const ch1Offset = planeSize;
  const ch2Offset = planeSize * 2;

  for (let i = 0; i < planeSize; i++) {
    const p = i * 4;
    const r = rgba[p] * scaleFactor;
    const g = rgba[p + 1] * scaleFactor;
    const b = rgba[p + 2] * scaleFactor;

    if (isBgr) {
      out[i] = b;
      out[ch1Offset + i] = g;
      out[ch2Offset + i] = r;
    } else {
      out[i] = r;
      out[ch1Offset + i] = g;
      out[ch2Offset + i] = b;
    }
  }

  return out;
}

/**
 * Browser-optimized reusable YOLOX preprocessor that leverages Canvas 2D
 * hardware-accelerated bilinear scaling directly from the full-resolution
 * 1280x720 source canvas (never downsampling through the 320x180 classical
 * analysis buffer) and reuses its offscreen canvas + Float32Array tensor buffer.
 */
export class YoloxCanvasPreprocessor {
  private letterboxCanvas: HTMLCanvasElement | null = null;
  private letterboxCtx: CanvasRenderingContext2D | null = null;
  private tensorBuffer: Float32Array = new Float32Array(0);
  private width = 0;
  private height = 0;

  private ensureSurface(targetW: number, targetH: number): void {
    const neededLen = 3 * targetW * targetH;
    if (this.tensorBuffer.length !== neededLen) {
      this.tensorBuffer = new Float32Array(neededLen);
    }

    if (typeof document === 'undefined') return;
    if (!this.letterboxCanvas) {
      this.letterboxCanvas = document.createElement('canvas');
    }
    if (this.width !== targetW || this.height !== targetH || !this.letterboxCtx) {
      this.width = targetW;
      this.height = targetH;
      this.letterboxCanvas.width = targetW;
      this.letterboxCanvas.height = targetH;
      this.letterboxCtx = this.letterboxCanvas.getContext('2d', {
        willReadFrequently: true,
      });
    }
  }

  public preprocessCanvas(
    sourceCanvas: HTMLCanvasElement,
    spec: ModelPreprocessingSpec,
  ): PreprocessOutput {
    const targetW = spec.inputWidth;
    const targetH = spec.inputHeight;
    const sourceWidth = sourceCanvas.width;
    const sourceHeight = sourceCanvas.height;

    this.ensureSurface(targetW, targetH);

    const ratio = Math.min(targetH / sourceHeight, targetW / sourceWidth);
    const resizedW = Math.max(1, Math.min(targetW, Math.floor(sourceWidth * ratio)));
    const resizedH = Math.max(1, Math.min(targetH, Math.floor(sourceHeight * ratio)));
    const padX =
      spec.letterboxAlignment === 'center'
        ? Math.floor((targetW - resizedW) / 2)
        : 0;
    const padY =
      spec.letterboxAlignment === 'center'
        ? Math.floor((targetH - resizedH) / 2)
        : 0;

    const ctx = this.letterboxCtx;
    if (!ctx) {
      throw new Error('Failed to acquire 2D canvas context for YOLOX preprocessing.');
    }

    const pad = Math.max(0, Math.min(255, Math.round(spec.padValue)));
    ctx.fillStyle = `rgb(${pad}, ${pad}, ${pad})`;
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(sourceCanvas, 0, 0, sourceWidth, sourceHeight, padX, padY, resizedW, resizedH);

    const imgData = ctx.getImageData(0, 0, targetW, targetH).data;
    const tensorData = packLetterboxedRgbaToNchw(
      imgData,
      targetW,
      targetH,
      spec,
      this.tensorBuffer,
    );

    return {
      tensorData,
      dims: [1, 3, targetH, targetW],
      ratio,
      resizedWidth: resizedW,
      resizedHeight: resizedH,
      sourceWidth,
      sourceHeight,
      inputWidth: targetW,
      inputHeight: targetH,
      padX,
      padY,
    };
  }

  public dispose(): void {
    this.letterboxCanvas = null;
    this.letterboxCtx = null;
    this.tensorBuffer = new Float32Array(0);
    this.width = 0;
    this.height = 0;
  }
}

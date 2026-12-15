export interface DensityMetrics {
  current: number;
  average: number;
  history: number[];
}

/**
 * Estimates frame-to-frame optical-flow motion density inside the ROI using
 * spatial-temporal gradient flow magnitude (horn-schunck / lucas-kanade
 * inspired dense magnitude approximation) and maintains a 10-frame rolling
 * mean matching main.py's density_history logic.
 */
export class MotionDensityEstimator {
  private prevGray: Uint8Array | null = null;
  private prevW = 0;
  private prevH = 0;
  private history: number[] = [];
  private readonly maxHistory: number;

  constructor(maxHistory = 10) {
    this.maxHistory = maxHistory;
  }

  public reset(): void {
    this.prevGray = null;
    this.prevW = 0;
    this.prevH = 0;
    this.history = [];
  }

  public update(currGray: Uint8Array, width: number, height: number): DensityMetrics {
    let current = 0;

    if (
      this.prevGray !== null &&
      this.prevW === width &&
      this.prevH === height &&
      currGray.length === this.prevGray.length &&
      width > 2 &&
      height > 2
    ) {
      const prev = this.prevGray;
      let magSum = 0;
      let sampleCount = 0;

      // Sample every 2nd pixel in ROI for smooth real-time optical flow estimation
      for (let y = 1; y < height - 1; y += 2) {
        const row = y * width;
        for (let x = 1; x < width - 1; x += 2) {
          const i = row + x;
          const it = currGray[i] - prev[i];
          const absIt = Math.abs(it);
          if (absIt > 4) {
            const ix = 0.5 * (currGray[i + 1] - currGray[i - 1]);
            const iy = 0.5 * (currGray[i + width] - currGray[i - width]);
            const gradSq = ix * ix + iy * iy + 64; // Tikhonov regularization
            const vx = (-it * ix) / gradSq;
            const vy = (-it * iy) / gradSq;
            const mag = Math.min(8, Math.hypot(vx, vy) * 14);
            magSum += mag;
          }
          sampleCount += 1;
        }
      }

      current = sampleCount > 0 ? magSum / sampleCount : 0;
      this.history.push(current);
      if (this.history.length > this.maxHistory) {
        this.history.shift();
      }
    }

    this.prevGray = new Uint8Array(currGray);
    this.prevW = width;
    this.prevH = height;

    const average =
      this.history.length > 0
        ? this.history.reduce((acc, v) => acc + v, 0) / this.history.length
        : 0;

    return {
      current,
      average,
      history: [...this.history],
    };
  }
}

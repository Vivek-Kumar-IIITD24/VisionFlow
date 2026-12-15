export type OccupancyLevel = 'Free' | 'Moderate' | 'Heavy';

export interface MotionIndexMetrics {
  /** Dimensionless gradient Motion Index for the current frame (0 = static). */
  motionIndex: number;
  /** 10-frame rolling mean of the dimensionless Motion Index. */
  avgMotionIndex: number;
  /** Rolling history of Motion Index values for sparkline rendering. */
  motionHistory: number[];
  /** Current foreground Road Occupancy percentage within the ROI (0..100%). */
  roadOccupancyPct: number;
  /** 10-frame rolling mean of Road Occupancy percentage (0..100%). */
  avgRoadOccupancyPct: number;
  /** Rolling history of Road Occupancy percentages. */
  occupancyHistory: number[];
  /** Qualitative road occupancy band based strictly on Road Occupancy %. */
  occupancyLevel: OccupancyLevel;
}

/**
 * Computes instantaneous Road Occupancy (%) directly from the binary foreground
 * mask within the configured ROI:
 *   occupancyPct = (foregroundPixels / totalRoiPixels) * 100
 */
export function computeRoadOccupancyPct(
  roiMask: Uint8Array,
  foregroundPixelCount?: number,
): number {
  if (roiMask.length === 0) return 0;
  let fgCount = foregroundPixelCount;
  if (fgCount === undefined) {
    fgCount = 0;
    for (let i = 0; i < roiMask.length; i++) {
      if (roiMask[i] > 0) fgCount += 1;
    }
  }
  const pct = (fgCount / roiMask.length) * 100;
  return Math.max(0, Math.min(100, pct));
}

export function classifyOccupancyLevel(occupancyPct: number): OccupancyLevel {
  if (occupancyPct >= 20) return 'Heavy';
  if (occupancyPct >= 6) return 'Moderate';
  return 'Free';
}

/**
 * Computes two distinct, clearly defined ROI traffic metrics:
 *
 * 1. **Motion Index** (dimensionless, >= 0):
 *    Calculated from temporal intensity difference It = I(t) - I(t-1) and central
 *    spatial gradients Ix, Iy using Tikhonov-regularized normal-flow magnitude:
 *      vx = (-It * Ix) / (Ix^2 + Iy^2 + 64)
 *      vy = (-It * Iy) / (Ix^2 + Iy^2 + 64)
 *      sampleMag = min(8, 14 * hypot(vx, vy))
 *    averaged over sampled interior ROI pixels (stride 2) and smoothed over a
 *    rolling 10-frame window.
 *    Note: This is a lightweight intensity-gradient Motion Index, NOT Farnebäck
 *    dense optical flow, and is intentionally separated from Road Occupancy.
 *
 * 2. **Road Occupancy (%)** (0%–100%):
 *    Percentage of ROI pixels classified as foreground in the cleaned binary
 *    background-subtraction mask, smoothed over a rolling 10-frame window.
 */
export class MotionAndOccupancyAnalyzer {
  private prevGray: Uint8Array = new Uint8Array(0);
  private hasPrev = false;
  private prevW = 0;
  private prevH = 0;

  private motionHistory: number[] = [];
  private occupancyHistory: number[] = [];
  private readonly maxHistory: number;

  constructor(maxHistory = 10) {
    this.maxHistory = maxHistory;
  }

  public reset(): void {
    this.hasPrev = false;
    this.prevW = 0;
    this.prevH = 0;
    this.motionHistory = [];
    this.occupancyHistory = [];
  }

  public update(
    currGray: Uint8Array,
    width: number,
    height: number,
    roiMask?: Uint8Array,
    foregroundPixelCount?: number,
  ): MotionIndexMetrics {
    let motionIndex = 0;

    // 1. Gradient Motion Index (reset cleanly if ROI dimensions changed)
    if (
      this.hasPrev &&
      this.prevW === width &&
      this.prevH === height &&
      currGray.length === this.prevGray.length &&
      width > 2 &&
      height > 2
    ) {
      const prev = this.prevGray;
      let magSum = 0;
      let sampleCount = 0;

      for (let y = 1; y < height - 1; y += 2) {
        const row = y * width;
        for (let x = 1; x < width - 1; x += 2) {
          const i = row + x;
          const it = currGray[i] - prev[i];
          if (Math.abs(it) > 4) {
            const ix = 0.5 * (currGray[i + 1] - currGray[i - 1]);
            const iy = 0.5 * (currGray[i + width] - currGray[i - width]);
            const gradSq = ix * ix + iy * iy + 64;
            const vx = (-it * ix) / gradSq;
            const vy = (-it * iy) / gradSq;
            magSum += Math.min(8, Math.hypot(vx, vy) * 14);
          }
          sampleCount += 1;
        }
      }

      motionIndex = sampleCount > 0 ? magSum / sampleCount : 0;
      this.motionHistory.push(motionIndex);
      if (this.motionHistory.length > this.maxHistory) {
        this.motionHistory.shift();
      }
    } else if (this.prevW !== width || this.prevH !== height) {
      this.motionHistory = [];
      this.occupancyHistory = [];
    }

    // Reuse prevGray allocation when dimensions are unchanged
    if (this.prevGray.length !== currGray.length) {
      this.prevGray = new Uint8Array(currGray.length);
    }
    this.prevGray.set(currGray);
    this.hasPrev = true;
    this.prevW = width;
    this.prevH = height;

    // 2. Road Occupancy (%) directly from ROI foreground mask
    const roadOccupancyPct = roiMask
      ? computeRoadOccupancyPct(roiMask, foregroundPixelCount)
      : 0;
    if (roiMask) {
      this.occupancyHistory.push(roadOccupancyPct);
      if (this.occupancyHistory.length > this.maxHistory) {
        this.occupancyHistory.shift();
      }
    }

    const avgMotionIndex =
      this.motionHistory.length > 0
        ? this.motionHistory.reduce((acc, v) => acc + v, 0) /
          this.motionHistory.length
        : 0;

    const avgRoadOccupancyPct =
      this.occupancyHistory.length > 0
        ? this.occupancyHistory.reduce((acc, v) => acc + v, 0) /
          this.occupancyHistory.length
        : 0;

    return {
      motionIndex,
      avgMotionIndex,
      motionHistory: [...this.motionHistory],
      roadOccupancyPct,
      avgRoadOccupancyPct,
      occupancyHistory: [...this.occupancyHistory],
      occupancyLevel: classifyOccupancyLevel(avgRoadOccupancyPct),
    };
  }
}

export { MotionAndOccupancyAnalyzer as MotionIndexEstimator };

/**
 * Pipeline performance instrumentation.
 *
 * Measures actual per-frame computer vision execution latency and throughput
 * independently of requestAnimationFrame cadence:
 *  - processingFps: actual processed frames per second over a sliding window
 *  - avgProcessingMs: rolling mean CV processing time (ms)
 *  - p95ProcessingMs: rolling 95th-percentile CV processing time (ms)
 *  - droppedFrames: estimated missed frame intervals when running continuously
 */

export interface PerfSnapshot {
  processingFps: number;
  avgProcessingMs: number;
  p95ProcessingMs: number;
  lastProcessingMs: number;
  droppedFrames: number;
  totalProcessedFrames: number;
  budgetMs: number;
}

export class PipelinePerfMonitor {
  private readonly budgetMs: number;
  private readonly windowSize: number;
  private readonly processingTimes: Float64Array;
  private readonly timestamps: Float64Array;
  private readonly scratchSorted: Float64Array;
  private cursor = 0;
  private sampleCount = 0;
  private totalProcessedFrames = 0;
  private droppedFrames = 0;
  private lastTimestampMs: number | null = null;
  private lastProcessingMs = 0;

  constructor(targetFps = 30, sampleWindow = 60) {
    this.budgetMs = targetFps > 0 ? 1000 / targetFps : 33.333;
    this.windowSize = Math.max(5, Math.floor(sampleWindow));
    this.processingTimes = new Float64Array(this.windowSize);
    this.timestamps = new Float64Array(this.windowSize);
    this.scratchSorted = new Float64Array(this.windowSize);
  }

  /**
   * Call when resuming after a pause or source switch so elapsed wall time
   * while paused is never counted as dropped frames.
   */
  markResumed(): void {
    this.lastTimestampMs = null;
  }

  /**
   * Records a single completed CV frame's execution time and wall timestamp.
   */
  recordFrame(processingMs: number, nowMs: number): void {
    const safeProcMs = Number.isFinite(processingMs) && processingMs >= 0 ? processingMs : 0;
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : 0;

    if (this.lastTimestampMs !== null) {
      const deltaMs = safeNowMs - this.lastTimestampMs;
      // Only treat gaps shorter than 2 seconds as active-run frame drops;
      // longer gaps indicate tab backgrounding or explicit pauses.
      if (deltaMs > 0 && deltaMs < 2000) {
        if (deltaMs > this.budgetMs * 1.5) {
          this.droppedFrames += Math.max(1, Math.round(deltaMs / this.budgetMs) - 1);
        } else if (safeProcMs > this.budgetMs) {
          this.droppedFrames += 1;
        }
      }
    } else if (safeProcMs > this.budgetMs) {
      this.droppedFrames += 1;
    }

    this.processingTimes[this.cursor] = safeProcMs;
    this.timestamps[this.cursor] = safeNowMs;
    this.cursor = (this.cursor + 1) % this.windowSize;
    if (this.sampleCount < this.windowSize) {
      this.sampleCount++;
    }

    this.totalProcessedFrames++;
    this.lastTimestampMs = safeNowMs;
    this.lastProcessingMs = safeProcMs;
  }

  /**
   * Computes current throughput and latency metrics.
   * Passing `nowMs` allows detecting stalled streams (0 FPS after >1500ms idle).
   */
  getSnapshot(nowMs?: number): PerfSnapshot {
    if (this.sampleCount === 0) {
      return {
        processingFps: 0,
        avgProcessingMs: 0,
        p95ProcessingMs: 0,
        lastProcessingMs: 0,
        droppedFrames: this.droppedFrames,
        totalProcessedFrames: this.totalProcessedFrames,
        budgetMs: Number(this.budgetMs.toFixed(1)),
      };
    }

    let sum = 0;
    for (let i = 0; i < this.sampleCount; i++) {
      const v = this.processingTimes[i];
      sum += v;
      this.scratchSorted[i] = v;
    }
    const avgProcessingMs = sum / this.sampleCount;

    // Sort active slice in-place for exact nearest-rank p95 latency
    const activeSlice = this.scratchSorted.subarray(0, this.sampleCount);
    activeSlice.sort();
    const p95Index = Math.min(
      this.sampleCount - 1,
      Math.max(0, Math.ceil(0.95 * this.sampleCount) - 1)
    );
    const p95ProcessingMs = activeSlice[p95Index];

    const processingFps = this.computeProcessingFps(nowMs);

    return {
      processingFps: Number(processingFps.toFixed(1)),
      avgProcessingMs: Number(avgProcessingMs.toFixed(2)),
      p95ProcessingMs: Number(p95ProcessingMs.toFixed(2)),
      lastProcessingMs: Number(this.lastProcessingMs.toFixed(2)),
      droppedFrames: this.droppedFrames,
      totalProcessedFrames: this.totalProcessedFrames,
      budgetMs: Number(this.budgetMs.toFixed(1)),
    };
  }

  private computeProcessingFps(nowMs?: number): number {
    if (this.sampleCount < 2 || this.lastTimestampMs === null) {
      return 0;
    }
    if (nowMs !== undefined && nowMs - this.lastTimestampMs > 1500) {
      return 0;
    }

    const latestTs = this.lastTimestampMs;
    const cutoffTs = latestTs - 1000;
    let oldestInWindow = latestTs;
    let countInWindow = 0;

    for (let i = 0; i < this.sampleCount; i++) {
      const ts = this.timestamps[i];
      if (ts >= cutoffTs && ts <= latestTs) {
        countInWindow++;
        if (ts < oldestInWindow) {
          oldestInWindow = ts;
        }
      }
    }

    if (countInWindow < 2) {
      return 0;
    }

    const spanMs = latestTs - oldestInWindow;
    if (spanMs <= 0) {
      return 0;
    }

    return ((countInWindow - 1) * 1000) / spanMs;
  }

  reset(): void {
    this.processingTimes.fill(0);
    this.timestamps.fill(0);
    this.scratchSorted.fill(0);
    this.cursor = 0;
    this.sampleCount = 0;
    this.totalProcessedFrames = 0;
    this.droppedFrames = 0;
    this.lastTimestampMs = null;
    this.lastProcessingMs = 0;
  }
}

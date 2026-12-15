/**
 * Frame pipeline latency and throughput instrumentation.
 *
 * Measures full per-frame pipeline latency (from frame capture through CV
 * detection, tracking, analytics, and Canvas rendering) plus optional per-stage
 * timing breakdowns, independently of requestAnimationFrame cadence:
 *  - processingFps: actual processed frames per second over a sliding 1-second window
 *  - avgFramePipelineMs: rolling mean full frame-pipeline latency (ms)
 *  - p95FramePipelineMs: rolling 95th-percentile full frame-pipeline latency (ms)
 *  - estimatedDroppedFrames: estimated missed target-FPS intervals during continuous runs
 *  - stages: rolling mean durations for capture, detection, tracking, analytics,
 *    and rendering (null unless real stage timings were recorded)
 *
 * All ring buffers are pre-allocated on construction for zero per-frame allocations.
 */

export interface FrameStageTimings {
  captureMs: number;
  detectionMs: number;
  trackingMs: number;
  analyticsMs: number;
  renderingMs: number;
}

export interface FrameStageAverages {
  captureMs: number;
  detectionMs: number;
  trackingMs: number;
  analyticsMs: number;
  renderingMs: number;
}

export interface PerfSnapshot {
  processingFps: number;
  avgFramePipelineMs: number;
  p95FramePipelineMs: number;
  lastFramePipelineMs: number;
  estimatedDroppedFrames: number;
  totalProcessedFrames: number;
  budgetMs: number;
  stages: FrameStageAverages | null;
}

function sanitizeDurationMs(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export class PipelinePerfMonitor {
  private readonly budgetMs: number;
  private readonly windowSize: number;
  private readonly pipelineTimes: Float64Array;
  private readonly timestamps: Float64Array;
  private readonly scratchSorted: Float64Array;

  // Pre-allocated stage timing ring buffers (populated only when stages are measured)
  private readonly captureTimes: Float64Array;
  private readonly detectionTimes: Float64Array;
  private readonly trackingTimes: Float64Array;
  private readonly analyticsTimes: Float64Array;
  private readonly renderingTimes: Float64Array;
  private stageCursor = 0;
  private stageSampleCount = 0;

  private cursor = 0;
  private sampleCount = 0;
  private totalProcessedFrames = 0;
  private estimatedDroppedFrames = 0;
  private lastTimestampMs: number | null = null;
  private lastFramePipelineMs = 0;

  constructor(targetFps = 30, sampleWindow = 60) {
    this.budgetMs = targetFps > 0 ? 1000 / targetFps : 33.333;
    this.windowSize = Math.max(5, Math.floor(sampleWindow));
    this.pipelineTimes = new Float64Array(this.windowSize);
    this.timestamps = new Float64Array(this.windowSize);
    this.scratchSorted = new Float64Array(this.windowSize);

    this.captureTimes = new Float64Array(this.windowSize);
    this.detectionTimes = new Float64Array(this.windowSize);
    this.trackingTimes = new Float64Array(this.windowSize);
    this.analyticsTimes = new Float64Array(this.windowSize);
    this.renderingTimes = new Float64Array(this.windowSize);
  }

  /**
   * Call when resuming after a pause, seek, or source switch so idle wall time
   * is never misclassified as estimated dropped frames.
   */
  markResumed(): void {
    this.lastTimestampMs = null;
  }

  /**
   * Records a completed frame's full pipeline latency, wall timestamp, and
   * optional measured stage durations (pass a reused object to avoid allocations).
   */
  recordFrame(
    framePipelineMs: number,
    nowMs: number,
    stages?: FrameStageTimings,
  ): void {
    const safePipelineMs = sanitizeDurationMs(framePipelineMs);
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : 0;

    if (this.lastTimestampMs !== null) {
      const deltaMs = safeNowMs - this.lastTimestampMs;
      // Only treat gaps shorter than 2 seconds as active-run frame drops;
      // longer gaps indicate tab backgrounding or explicit pauses.
      if (deltaMs > 0 && deltaMs < 2000) {
        if (deltaMs > this.budgetMs * 1.5) {
          this.estimatedDroppedFrames += Math.max(
            1,
            Math.round(deltaMs / this.budgetMs) - 1,
          );
        } else if (safePipelineMs > this.budgetMs) {
          this.estimatedDroppedFrames += 1;
        }
      }
    } else if (safePipelineMs > this.budgetMs) {
      this.estimatedDroppedFrames += 1;
    }

    this.pipelineTimes[this.cursor] = safePipelineMs;
    this.timestamps[this.cursor] = safeNowMs;
    this.cursor = (this.cursor + 1) % this.windowSize;
    if (this.sampleCount < this.windowSize) {
      this.sampleCount += 1;
    }

    if (stages !== undefined) {
      this.captureTimes[this.stageCursor] = sanitizeDurationMs(stages.captureMs);
      this.detectionTimes[this.stageCursor] = sanitizeDurationMs(stages.detectionMs);
      this.trackingTimes[this.stageCursor] = sanitizeDurationMs(stages.trackingMs);
      this.analyticsTimes[this.stageCursor] = sanitizeDurationMs(stages.analyticsMs);
      this.renderingTimes[this.stageCursor] = sanitizeDurationMs(stages.renderingMs);
      this.stageCursor = (this.stageCursor + 1) % this.windowSize;
      if (this.stageSampleCount < this.windowSize) {
        this.stageSampleCount += 1;
      }
    }

    this.totalProcessedFrames += 1;
    this.lastTimestampMs = safeNowMs;
    this.lastFramePipelineMs = safePipelineMs;
  }

  /**
   * Computes current throughput, full frame-pipeline latency, estimated drops,
   * and rolling stage averages (null if stage timings were not recorded).
   */
  getSnapshot(nowMs?: number): PerfSnapshot {
    if (this.sampleCount === 0) {
      return {
        processingFps: 0,
        avgFramePipelineMs: 0,
        p95FramePipelineMs: 0,
        lastFramePipelineMs: 0,
        estimatedDroppedFrames: this.estimatedDroppedFrames,
        totalProcessedFrames: this.totalProcessedFrames,
        budgetMs: Number(this.budgetMs.toFixed(1)),
        stages: null,
      };
    }

    let sum = 0;
    for (let i = 0; i < this.sampleCount; i++) {
      const v = this.pipelineTimes[i];
      sum += v;
      this.scratchSorted[i] = v;
    }
    const avgFramePipelineMs = sum / this.sampleCount;

    const activeSlice = this.scratchSorted.subarray(0, this.sampleCount);
    activeSlice.sort();
    const p95Index = Math.min(
      this.sampleCount - 1,
      Math.max(0, Math.ceil(0.95 * this.sampleCount) - 1),
    );
    const p95FramePipelineMs = activeSlice[p95Index];

    const processingFps = this.computeProcessingFps(nowMs);

    let stages: FrameStageAverages | null = null;
    if (this.stageSampleCount > 0) {
      let capSum = 0;
      let detSum = 0;
      let trkSum = 0;
      let anaSum = 0;
      let rndSum = 0;
      for (let i = 0; i < this.stageSampleCount; i++) {
        capSum += this.captureTimes[i];
        detSum += this.detectionTimes[i];
        trkSum += this.trackingTimes[i];
        anaSum += this.analyticsTimes[i];
        rndSum += this.renderingTimes[i];
      }
      const n = this.stageSampleCount;
      stages = {
        captureMs: Number((capSum / n).toFixed(2)),
        detectionMs: Number((detSum / n).toFixed(2)),
        trackingMs: Number((trkSum / n).toFixed(2)),
        analyticsMs: Number((anaSum / n).toFixed(2)),
        renderingMs: Number((rndSum / n).toFixed(2)),
      };
    }

    return {
      processingFps: Number(processingFps.toFixed(1)),
      avgFramePipelineMs: Number(avgFramePipelineMs.toFixed(2)),
      p95FramePipelineMs: Number(p95FramePipelineMs.toFixed(2)),
      lastFramePipelineMs: Number(this.lastFramePipelineMs.toFixed(2)),
      estimatedDroppedFrames: this.estimatedDroppedFrames,
      totalProcessedFrames: this.totalProcessedFrames,
      budgetMs: Number(this.budgetMs.toFixed(1)),
      stages,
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
        countInWindow += 1;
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
    this.pipelineTimes.fill(0);
    this.timestamps.fill(0);
    this.scratchSorted.fill(0);
    this.captureTimes.fill(0);
    this.detectionTimes.fill(0);
    this.trackingTimes.fill(0);
    this.analyticsTimes.fill(0);
    this.renderingTimes.fill(0);
    this.cursor = 0;
    this.sampleCount = 0;
    this.stageCursor = 0;
    this.stageSampleCount = 0;
    this.totalProcessedFrames = 0;
    this.estimatedDroppedFrames = 0;
    this.lastTimestampMs = null;
    this.lastFramePipelineMs = 0;
  }
}

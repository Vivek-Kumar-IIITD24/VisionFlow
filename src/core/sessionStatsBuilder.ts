import type { VehicleClassName } from './detection/cocoClasses';
import type { DetectionMethod } from './detection/VehicleDetector';
import type { PerfSnapshot } from './perfMonitor';
import type {
  SessionStatsSnapshot,
  SessionSyncManager,
} from '../services/sessionSyncManager';

export interface SessionStatsSourceData {
  detectorMethod: DetectionMethod;
  /** Actual execution provider used by this detector session (e.g., 'canvas-cpu', 'webgpu', 'wasm'). */
  executionProvider: string | null;
  totalProcessedFrames: number;
  totalDetections: number;
  totalCounted: number;
  positiveDirectionCount: number;
  negativeDirectionCount: number;
  classCounts: Record<VehicleClassName, number>;
  perf: Pick<
    PerfSnapshot,
    | 'processingFps'
    | 'avgFramePipelineMs'
    | 'p95FramePipelineMs'
    | 'estimatedDroppedFrames'
  >;
  /** Road occupancy (%) computed by Classical CV foreground mask, or null for YOLOX. */
  lastRoadOccupancyPct: number | null;
}

/**
 * Pure snapshot builder that strictly isolates Classical CV and YOLOX session metadata.
 *
 * Guarantees:
 * - Classical sessions preserve their actual provider ('canvas-cpu') and ROI occupancy.
 * - YOLOX sessions preserve their actual execution provider ('webgpu' / 'wasm' / etc.)
 *   and ALWAYS emit averageRoadOccupancyPct: null (never Classical-only metrics).
 */
export function buildSessionStatsSnapshot(
  source: SessionStatsSourceData,
): SessionStatsSnapshot {
  const isYolox = source.detectorMethod === 'yolox';
  const resolvedProvider = isYolox
    ? (source.executionProvider ?? 'unloaded')
    : (source.executionProvider || 'canvas-cpu');

  return {
    executionProvider: resolvedProvider,
    totalProcessedFrames: source.totalProcessedFrames,
    totalDetections: source.totalDetections,
    totalCounted: source.totalCounted,
    positiveDirectionCount: source.positiveDirectionCount,
    negativeDirectionCount: source.negativeDirectionCount,
    classCounts: { ...source.classCounts },
    averageProcessingFps: source.perf.processingFps,
    averagePipelineLatencyMs: source.perf.avgFramePipelineMs,
    p95PipelineLatencyMs: source.perf.p95FramePipelineMs,
    estimatedDroppedFrames: source.perf.estimatedDroppedFrames,
    averageRoadOccupancyPct: isYolox ? null : source.lastRoadOccupancyPct,
  };
}

/**
 * Coordinates a safe detector-method switch:
 * 1. Captures the outgoing session's snapshot using the OLD detector & provider.
 * 2. Finalizes the outgoing session BEFORE mutating active detector state.
 * 3. Invokes `applyNextDetector` only after the old session has been handed its snapshot.
 */
export function finalizeSessionBeforeDetectorSwitch(params: {
  syncManager: SessionSyncManager;
  outgoingStats: SessionStatsSourceData;
  applyNextDetector: () => void;
}): Promise<void> {
  const snapshot = buildSessionStatsSnapshot(params.outgoingStats);
  const completionPromise = params.syncManager.getActiveLocalSessionId()
    ? params.syncManager.completeActiveSession(snapshot)
    : Promise.resolve();
  params.applyNextDetector();
  return completionPromise;
}

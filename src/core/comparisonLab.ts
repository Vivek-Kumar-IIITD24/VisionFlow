import type { VehicleClassName } from './detection/cocoClasses';
import type { DetectionMethod } from './detection/VehicleDetector';

export const COMPARISON_DISCLAIMER =
  'Performance and output comparison — not a ground-truth accuracy evaluation.';

export interface ComparisonRunRecord {
  id: string;
  recordedAtIso: string;
  method: DetectionMethod;
  modelName: string;
  executionProvider: string;
  sourceLabel: string;
  videoResolution: string;
  roiRange: string;
  lineConfig: string;
  framesProcessed: number;
  processingFps: number;
  avgFramePipelineMs: number;
  p95FramePipelineMs: number;
  avgInferenceMs: number | null;
  modelInitMs: number | null;
  estimatedDroppedFrames: number;
  totalDetections: number;
  totalCounted: number;
  positiveDirectionCount: number;
  negativeDirectionCount: number;
  classCounts: Record<VehicleClassName, number>;
  avgRoadOccupancyPct: number | null;
  syncStatus?: 'local' | 'pending' | 'saved' | 'error';
  backendRunId?: string;
}

function escapeCsv(val: string | number | null): string {
  if (val === null || val === undefined) return 'N/A';
  const s = String(val);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildComparisonCsv(
  runs: readonly ComparisonRunRecord[],
): string {
  const header = [
    'run_id',
    'recorded_at',
    'method',
    'model',
    'execution_provider',
    'source',
    'video_resolution',
    'roi',
    'counting_line',
    'frames_processed',
    'processing_fps',
    'avg_frame_pipeline_ms',
    'p95_frame_pipeline_ms',
    'avg_inference_ms',
    'model_init_ms',
    'estimated_dropped_frames',
    'total_detections',
    'total_counted',
    'positive_direction_count',
    'negative_direction_count',
    'cars',
    'trucks',
    'buses',
    'motorcycles',
    'bicycles',
    'moving_objects',
    'avg_road_occupancy_pct',
    'evaluation_note',
  ].join(',');

  const rows = runs.map((r) =>
    [
      r.id,
      r.recordedAtIso,
      r.method,
      r.modelName,
      r.executionProvider,
      r.sourceLabel,
      r.videoResolution,
      r.roiRange,
      r.lineConfig,
      r.framesProcessed,
      r.processingFps,
      r.avgFramePipelineMs,
      r.p95FramePipelineMs,
      r.avgInferenceMs,
      r.modelInitMs,
      r.estimatedDroppedFrames,
      r.totalDetections,
      r.totalCounted,
      r.positiveDirectionCount,
      r.negativeDirectionCount,
      r.classCounts.Car,
      r.classCounts.Truck,
      r.classCounts.Bus,
      r.classCounts.Motorcycle,
      r.classCounts.Bicycle,
      r.classCounts['Moving Object'],
      r.avgRoadOccupancyPct !== null ? r.avgRoadOccupancyPct.toFixed(2) : null,
      COMPARISON_DISCLAIMER,
    ]
      .map(escapeCsv)
      .join(','),
  );

  return `${header}\n${rows.join('\n')}`;
}

/**
 * Generates strictly operational, evidence-based comparison findings without
 * fabricating accuracy, precision, recall, or mAP metrics.
 */
export function generateOperationalFindings(
  classical: ComparisonRunRecord | null,
  yolox: ComparisonRunRecord | null,
): string[] {
  const findings: string[] = [];

  if (!classical && !yolox) {
    return [
      'Capture a Classical CV run and a YOLOX AI run on the same video to compare operational throughput, latency, and detection outputs side by side.',
    ];
  }

  if (classical && !yolox) {
    findings.push(
      `Classical CV processed ${classical.framesProcessed} frames at ${classical.processingFps.toFixed(1)} FPS (${classical.avgFramePipelineMs.toFixed(1)} ms avg latency) with ${classical.totalCounted} counted moving objects and ${classical.avgRoadOccupancyPct?.toFixed(1) ?? '0.0'}% avg ROI occupancy.`,
    );
    findings.push(
      'Run YOLOX AI on the same video and ROI to compare semantic class outputs and inference overhead.',
    );
    return findings;
  }

  if (!classical && yolox) {
    findings.push(
      `YOLOX AI (${yolox.executionProvider.toUpperCase()}) processed ${yolox.framesProcessed} frames at ${yolox.processingFps.toFixed(1)} FPS (${yolox.avgInferenceMs?.toFixed(1) ?? 'N/A'} ms avg inference, ${yolox.avgFramePipelineMs.toFixed(1)} ms avg full pipeline) with ${yolox.totalCounted} counted classified vehicles.`,
    );
    findings.push(
      'Run Classical CV on the same video and ROI to establish the lightweight background-subtraction baseline.',
    );
    return findings;
  }

  if (classical && yolox) {
    if (classical.sourceLabel !== yolox.sourceLabel) {
      findings.push(
        `Note: Runs were captured on different sources (${classical.sourceLabel} vs ${yolox.sourceLabel}). For a controlled comparison, capture both runs on the same video.`,
      );
    }

    const latencyRatio =
      classical.avgFramePipelineMs > 0
        ? yolox.avgFramePipelineMs / classical.avgFramePipelineMs
        : null;
    findings.push(
      `Throughput & Latency: Classical CV ran at ${classical.processingFps.toFixed(1)} FPS (${classical.avgFramePipelineMs.toFixed(1)} ms avg / ${classical.p95FramePipelineMs.toFixed(1)} ms p95) vs YOLOX (${yolox.executionProvider.toUpperCase()}) at ${yolox.processingFps.toFixed(1)} FPS (${yolox.avgFramePipelineMs.toFixed(1)} ms avg / ${yolox.p95FramePipelineMs.toFixed(1)} ms p95${latencyRatio ? `, ${latencyRatio.toFixed(1)}× pipeline latency` : ''}).`,
    );

    if (yolox.avgInferenceMs !== null) {
      findings.push(
        `Model Overhead: YOLOX spent ${yolox.avgInferenceMs.toFixed(1)} ms/frame on ONNX Runtime inference${yolox.modelInitMs !== null ? ` after ${Math.round(yolox.modelInitMs)} ms one-time model initialization` : ''}, whereas Classical CV required 0 ms model initialization.`,
      );
    }

    const classSummary = (
      ['Car', 'Truck', 'Bus', 'Motorcycle', 'Bicycle'] as const
    )
      .filter((k) => yolox.classCounts[k] > 0)
      .map((k) => `${yolox.classCounts[k]} ${k}`)
      .join(', ');

    findings.push(
      `Output Semantics: Classical CV counted ${classical.totalCounted} unlabeled moving objects and measured ${classical.avgRoadOccupancyPct?.toFixed(1) ?? '0.0'}% ROI foreground occupancy. YOLOX counted ${yolox.totalCounted} semantic vehicles${classSummary ? ` (${classSummary})` : ''}; differing counts reflect algorithmic differences and do not indicate ground-truth accuracy without labeled annotations.`,
    );
  }

  return findings;
}

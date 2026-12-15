import type { ComparisonRunRecord } from '../core/comparisonLab';
import type { DetectionMethod } from '../core/detection/VehicleDetector';
import type { VisionFlowApiClient } from './apiClient';

export interface ComparisonRunCreatePayload {
  session_id: string;
  client_run_id: string;
  method: DetectionMethod;
  model_name: string;
  execution_provider: string;
  source_label: string;
  video_resolution: string;
  roi_config: string;
  counting_line_config: string;
  frames_processed: number;
  processing_fps: number;
  average_pipeline_latency_ms: number;
  p95_pipeline_latency_ms: number;
  average_inference_ms: number | null;
  model_initialization_ms: number | null;
  estimated_dropped_frames: number;
  total_detections: number;
  total_counted: number;
  directional_counts_json: Record<string, number>;
  class_counts_json: Record<string, number>;
  average_road_occupancy_pct: number | null;
  recorded_at: string;
}

export interface BackendComparisonRunDto extends ComparisonRunCreatePayload {
  id: string;
  created_at: string;
}

export interface ComparisonRunListResponseDto {
  items: BackendComparisonRunDto[];
  total: number;
}

export function toComparisonRunPayload(
  record: ComparisonRunRecord,
  sessionId: string,
): ComparisonRunCreatePayload {
  const isYolox = record.method === 'yolox';
  return {
    session_id: sessionId,
    client_run_id: record.id,
    method: record.method,
    model_name: record.modelName,
    execution_provider: record.executionProvider,
    source_label: record.sourceLabel,
    video_resolution: record.videoResolution,
    roi_config: record.roiRange,
    counting_line_config: record.lineConfig,
    frames_processed: Math.max(0, Math.round(record.framesProcessed)),
    processing_fps: Math.max(0, Number(record.processingFps.toFixed(2))),
    average_pipeline_latency_ms: Math.max(
      0,
      Number(record.avgFramePipelineMs.toFixed(2)),
    ),
    p95_pipeline_latency_ms: Math.max(
      0,
      Number(record.p95FramePipelineMs.toFixed(2)),
    ),
    average_inference_ms:
      isYolox && record.avgInferenceMs !== null
        ? Math.max(0, Number(record.avgInferenceMs.toFixed(2)))
        : null,
    model_initialization_ms:
      record.modelInitMs !== null
        ? Math.max(0, Number(record.modelInitMs.toFixed(2)))
        : null,
    estimated_dropped_frames: Math.max(
      0,
      Math.round(record.estimatedDroppedFrames),
    ),
    total_detections: Math.max(0, Math.round(record.totalDetections)),
    total_counted: Math.max(0, Math.round(record.totalCounted)),
    directional_counts_json: {
      positive: record.positiveDirectionCount,
      negative: record.negativeDirectionCount,
    },
    class_counts_json: { ...record.classCounts },
    average_road_occupancy_pct: isYolox
      ? null
      : record.avgRoadOccupancyPct !== null
        ? Math.max(0, Math.min(100, Number(record.avgRoadOccupancyPct.toFixed(2))))
        : null,
    recorded_at: record.recordedAtIso,
  };
}

export class ComparisonApiService {
  constructor(private readonly client: VisionFlowApiClient) {}

  persistRun(
    token: string,
    payload: ComparisonRunCreatePayload,
    keepalive = false,
  ): Promise<BackendComparisonRunDto> {
    return this.client.request<BackendComparisonRunDto>('/api/v1/comparison-runs', {
      method: 'POST',
      token,
      body: payload,
      keepalive,
    });
  }

  listRuns(
    sessionId: string,
    token: string,
  ): Promise<ComparisonRunListResponseDto> {
    return this.client.request<ComparisonRunListResponseDto>(
      `/api/v1/sessions/${sessionId}/comparison-runs`,
      {
        method: 'GET',
        token,
      },
    );
  }

  deleteRun(runId: string, token: string): Promise<void> {
    return this.client.request<void>(`/api/v1/comparison-runs/${runId}`, {
      method: 'DELETE',
      token,
    });
  }
}

import type { DetectionMethod } from '../core/detection/VehicleDetector';
import type { VisionFlowApiClient } from './apiClient';

export type BackendSourceType = 'upload' | 'synthetic_sample' | 'webcam';

export interface SessionCreatePayload {
  source_type: BackendSourceType;
  source_label: string;
  detector_method: DetectionMethod;
  model_name?: string | null;
  model_version?: string | null;
  execution_provider?: string | null;
  video_width: number;
  video_height: number;
  settings_json: Record<string, unknown>;
  started_at?: string;
}

export interface SessionUpdatePayload {
  execution_provider?: string | null;
  settings_json?: Record<string, unknown>;
  total_processed_frames?: number;
  total_detections?: number;
  total_counted?: number;
  positive_direction_count?: number;
  negative_direction_count?: number;
  average_processing_fps?: number;
  average_pipeline_latency_ms?: number;
  p95_pipeline_latency_ms?: number;
  estimated_dropped_frames?: number;
  average_road_occupancy_pct?: number | null;
}

export interface SessionCompletePayload extends SessionUpdatePayload {
  ended_at?: string;
}

export interface BackendSessionDto {
  id: string;
  source_type: BackendSourceType;
  source_label: string;
  detector_method: DetectionMethod;
  model_name: string | null;
  model_version: string | null;
  execution_provider: string | null;
  video_width: number;
  video_height: number;
  settings_json: Record<string, unknown>;
  started_at: string;
  ended_at: string | null;
  total_processed_frames: number;
  total_detections: number;
  total_counted: number;
  positive_direction_count: number;
  negative_direction_count: number;
  average_processing_fps: number;
  average_pipeline_latency_ms: number;
  p95_pipeline_latency_ms: number;
  estimated_dropped_frames: number;
  average_road_occupancy_pct: number | null;
  created_at: string;
  updated_at: string;
}

export interface SessionCreateResponseDto {
  session: BackendSessionDto;
  access_token: string;
  token_type: 'bearer';
}

export interface SessionSummaryDto {
  session_id: string;
  detector_method: DetectionMethod;
  source_type: BackendSourceType;
  source_label: string;
  model_name: string | null;
  model_version: string | null;
  execution_provider: string | null;
  total_processed_frames: number;
  total_detections: number;
  total_counted: number;
  persisted_event_count: number;
  positive_direction_count: number;
  negative_direction_count: number;
  class_counts: Record<string, number>;
  directional_class_counts: Record<string, Record<string, number>>;
  average_processing_fps: number;
  average_pipeline_latency_ms: number;
  p95_pipeline_latency_ms: number;
  estimated_dropped_frames: number;
  average_road_occupancy_pct: number | null;
  road_occupancy_supported: boolean;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number | null;
}

export interface CreateSessionRequestOptions {
  idempotencyKey: string;
  token: string;
  keepalive?: boolean;
}

export class SessionApiService {
  constructor(private readonly client: VisionFlowApiClient) {}

  createSession(
    payload: SessionCreatePayload,
    options: CreateSessionRequestOptions,
  ): Promise<SessionCreateResponseDto> {
    return this.client.request<SessionCreateResponseDto>('/api/v1/sessions', {
      method: 'POST',
      body: payload,
      idempotencyKey: options.idempotencyKey,
      token: options.token,
      keepalive: options.keepalive ?? false,
    });
  }

  getSession(sessionId: string, token: string): Promise<BackendSessionDto> {
    return this.client.request<BackendSessionDto>(`/api/v1/sessions/${sessionId}`, {
      method: 'GET',
      token,
    });
  }

  updateSession(
    sessionId: string,
    token: string,
    payload: SessionUpdatePayload,
    keepalive = false,
  ): Promise<BackendSessionDto> {
    return this.client.request<BackendSessionDto>(`/api/v1/sessions/${sessionId}`, {
      method: 'PATCH',
      token,
      body: payload,
      keepalive,
    });
  }

  completeSession(
    sessionId: string,
    token: string,
    payload: SessionCompletePayload,
    keepalive = false,
  ): Promise<BackendSessionDto> {
    return this.client.request<BackendSessionDto>(
      `/api/v1/sessions/${sessionId}/complete`,
      {
        method: 'POST',
        token,
        body: payload,
        keepalive,
      },
    );
  }

  deleteSession(
    sessionId: string,
    token: string,
    keepalive = false,
  ): Promise<void> {
    return this.client.request<void>(`/api/v1/sessions/${sessionId}`, {
      method: 'DELETE',
      token,
      keepalive,
    });
  }

  getSessionSummary(sessionId: string, token: string): Promise<SessionSummaryDto> {
    return this.client.request<SessionSummaryDto>(
      `/api/v1/sessions/${sessionId}/summary`,
      {
        method: 'GET',
        token,
      },
    );
  }
}

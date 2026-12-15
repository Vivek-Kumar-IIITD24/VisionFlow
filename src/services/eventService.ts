import type { VehicleClassName } from '../core/detection/cocoClasses';
import type { DetectionMethod } from '../core/detection/VehicleDetector';
import type {
  CountedVehicleEvent,
  CountingLineOrientation,
  CrossingDirectionLabel,
  CrossingPolarity,
} from '../core/vehicleCounter';
import type { VisionFlowApiClient } from './apiClient';

export interface VehicleEventPayload {
  client_event_id: string;
  track_id: number;
  frame_index: number;
  class_id: number | null;
  class_name: VehicleClassName;
  confidence: number | null;
  source: DetectionMethod;
  direction: CrossingDirectionLabel;
  orientation: CountingLineOrientation;
  crossing_polarity: CrossingPolarity;
  centroid_x: number;
  centroid_y: number;
  width: number;
  height: number;
  event_timestamp: string;
}

export interface VehicleEventBatchResponseDto {
  accepted: number;
  duplicate: number;
  rejected: number;
  session_id: string;
}

export interface BackendVehicleEventDto extends VehicleEventPayload {
  id: string;
  session_id: string;
  created_at: string;
}

export interface VehicleEventListResponseDto {
  items: BackendVehicleEventDto[];
  total: number;
  limit: number;
  offset: number;
}

export function generateUuidV4(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID();
  }
  const hex = '0123456789abcdef';
  const bytes = new Uint8Array(16);
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    if (i === 4 || i === 6 || i === 8 || i === 10) out += '-';
    out += hex[(bytes[i] >> 4) & 0x0f] + hex[bytes[i] & 0x0f];
  }
  return out;
}

export function toVehicleEventPayload(
  event: CountedVehicleEvent,
  clientEventId?: string,
): VehicleEventPayload {
  const isClassical = event.source === 'classical';
  return {
    client_event_id: clientEventId ?? generateUuidV4(),
    track_id: Math.max(0, Math.round(event.id)),
    frame_index: Math.max(0, Math.round(event.frame)),
    class_id: isClassical ? null : (event.classId ?? null),
    class_name: event.className,
    confidence:
      isClassical || event.confidence === undefined
        ? null
        : Math.max(0, Math.min(1, Number(event.confidence.toFixed(4)))),
    source: event.source,
    direction: event.direction,
    orientation: event.orientation,
    crossing_polarity: event.polarity,
    centroid_x: Number(event.centroidX.toFixed(2)),
    centroid_y: Number(event.centroidY.toFixed(2)),
    width: Math.max(0, Number(event.width.toFixed(2))),
    height: Math.max(0, Number(event.height.toFixed(2))),
    event_timestamp: event.timestampIso || new Date().toISOString(),
  };
}

export class EventApiService {
  constructor(private readonly client: VisionFlowApiClient) {}

  ingestBatch(
    sessionId: string,
    token: string,
    events: VehicleEventPayload[],
    keepalive = false,
  ): Promise<VehicleEventBatchResponseDto> {
    return this.client.request<VehicleEventBatchResponseDto>(
      `/api/v1/sessions/${sessionId}/events/batch`,
      {
        method: 'POST',
        token,
        body: { events },
        keepalive,
      },
    );
  }

  listEvents(
    sessionId: string,
    token: string,
    params?: {
      className?: VehicleClassName;
      direction?: CrossingDirectionLabel;
      limit?: number;
      offset?: number;
    },
  ): Promise<VehicleEventListResponseDto> {
    const query = new URLSearchParams();
    if (params?.className) query.set('class_name', params.className);
    if (params?.direction) query.set('direction', params.direction);
    if (params?.limit !== undefined) query.set('limit', String(params.limit));
    if (params?.offset !== undefined) query.set('offset', String(params.offset));
    const qs = query.toString();
    return this.client.request<VehicleEventListResponseDto>(
      `/api/v1/sessions/${sessionId}/events${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        token,
      },
    );
  }
}

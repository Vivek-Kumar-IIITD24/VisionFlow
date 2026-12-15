import type { ComparisonRunRecord } from '../core/comparisonLab';
import type { VehicleClassName } from '../core/detection/cocoClasses';
import { createEmptyClassCounts } from '../core/detection/cocoClasses';
import type { DetectionMethod } from '../core/detection/VehicleDetector';
import type { CountedVehicleEvent } from '../core/vehicleCounter';
import { ApiClientError, VisionFlowApiClient } from './apiClient';
import {
  ComparisonApiService,
  toComparisonRunPayload,
} from './comparisonService';
import {
  EventApiService,
  generateUuidV4,
  toVehicleEventPayload,
  type VehicleEventPayload,
} from './eventService';
import {
  SessionApiService,
  type BackendSourceType,
  type SessionCreatePayload,
  type SessionSummaryDto,
  type SessionUpdatePayload,
} from './sessionService';

export type BackendConnectionStatus =
  | 'connected'
  | 'syncing'
  | 'offline'
  | 'pending'
  | 'error';

export type RecordPersistenceStatus = 'local' | 'pending' | 'saved' | 'error';

export interface StartSessionInput {
  sourceType: BackendSourceType;
  sourceLabel: string;
  detectorMethod: DetectionMethod;
  modelName: string | null;
  modelVersion: string | null;
  executionProvider: string | null;
  videoWidth: number;
  videoHeight: number;
  settingsJson: Record<string, unknown>;
}

export interface SessionStatsSnapshot {
  executionProvider: string | null;
  totalProcessedFrames: number;
  totalDetections: number;
  totalCounted: number;
  positiveDirectionCount: number;
  negativeDirectionCount: number;
  classCounts: Record<VehicleClassName, number>;
  averageProcessingFps: number;
  averagePipelineLatencyMs: number;
  p95PipelineLatencyMs: number;
  estimatedDroppedFrames: number;
  averageRoadOccupancyPct: number | null;
}

export interface TrackedSessionRecord {
  localId: string;
  backendSessionId: string | null;
  sourceType: BackendSourceType;
  sourceLabel: string;
  detectorMethod: DetectionMethod;
  modelName: string | null;
  modelVersion: string | null;
  executionProvider: string | null;
  videoWidth: number;
  videoHeight: number;
  startedAtIso: string;
  endedAtIso: string | null;
  totalProcessedFrames: number;
  totalDetections: number;
  totalCounted: number;
  positiveDirectionCount: number;
  negativeDirectionCount: number;
  classCounts: Record<VehicleClassName, number>;
  averageProcessingFps: number;
  averagePipelineLatencyMs: number;
  p95PipelineLatencyMs: number;
  estimatedDroppedFrames: number;
  averageRoadOccupancyPct: number | null;
  persistenceStatus: RecordPersistenceStatus;
  persistedEventCount: number;
  lastError: string | null;
}

export interface SyncStateSnapshot {
  connectionStatus: BackendConnectionStatus;
  backendConfigured: boolean;
  activeLocalSessionId: string | null;
  pendingEventCount: number;
  pendingComparisonCount: number;
  droppedQueueEvents: number;
  lastSyncedAtIso: string | null;
  lastError: string | null;
  sessions: TrackedSessionRecord[];
}

interface QueuedEventItem {
  localSessionId: string;
  payload: VehicleEventPayload;
}

interface QueuedComparisonItem {
  localSessionId: string | null;
  record: ComparisonRunRecord;
  attempts: number;
}

const MAX_EVENT_QUEUE_SIZE = 500;
const EVENT_BATCH_SIZE = 25;
const MAX_AUTO_RETRIES = 4;
const BASE_BACKOFF_MS = 1000;
const MAX_SESSIONS_RETAINED = 30;

/**
 * Coordinates non-blocking analytics persistence between VisionFlow's browser CV
 * pipeline and the FastAPI/PostgreSQL backend.
 *
 * Security & Resilience design:
 * - Session Bearer tokens live exclusively in JS memory for the active browser tab
 *   (never written to localStorage/sessionStorage or query parameters).
 * - Never blocks video playback, Classical CV, or YOLOX inference.
 * - Bounded queues & exponential backoff prevent memory growth during outages.
 * - Never fabricates a "connected" status; requires a live /health/ready or API 2xx.
 */
export class SessionSyncManager {
  private readonly client: VisionFlowApiClient;
  private readonly sessionsApi: SessionApiService;
  private readonly eventsApi: EventApiService;
  private readonly comparisonsApi: ComparisonApiService;
  private readonly batchIntervalMs: number;

  // In-memory session token store keyed by localSessionId (never persisted to disk)
  private readonly sessionTokens = new Map<string, string>();
  private readonly sessionsById = new Map<string, TrackedSessionRecord>();
  private readonly sessionOrder: string[] = [];
  private readonly sessionCreateInFlight = new Map<string, Promise<void>>();
  private readonly sessionCreateInputs = new Map<string, StartSessionInput>();

  private activeLocalSessionId: string | null = null;
  private eventQueue: QueuedEventItem[] = [];
  private comparisonQueue: QueuedComparisonItem[] = [];
  private droppedQueueEvents = 0;

  private backendReachable = false;
  private isFlushing = false;
  private consecutiveFailures = 0;
  private nextRetryAtMs = 0;
  private lastSyncedAtIso: string | null = null;
  private lastError: string | null = null;

  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<(snap: SyncStateSnapshot) => void>();
  private readonly comparisonSyncListeners = new Set<
    (clientRunId: string, status: RecordPersistenceStatus, backendId?: string) => void
  >();

  constructor(options?: {
    client?: VisionFlowApiClient;
    batchIntervalMs?: number;
    enableAutoTimer?: boolean;
  }) {
    this.client = options?.client ?? new VisionFlowApiClient();
    this.sessionsApi = new SessionApiService(this.client);
    this.eventsApi = new EventApiService(this.client);
    this.comparisonsApi = new ComparisonApiService(this.client);
    this.batchIntervalMs = options?.batchIntervalMs ?? 2500;

    if (options?.enableAutoTimer !== false && typeof globalThis.setInterval === 'function') {
      this.flushTimer = globalThis.setInterval(() => {
        if (
          this.eventQueue.length > 0 ||
          this.comparisonQueue.length > 0
        ) {
          void this.flushPending();
        }
      }, this.batchIntervalMs);
    }
  }

  subscribe(listener: (snap: SyncStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeComparisonStatus(
    listener: (
      clientRunId: string,
      status: RecordPersistenceStatus,
      backendId?: string,
    ) => void,
  ): () => void {
    this.comparisonSyncListeners.add(listener);
    return () => {
      this.comparisonSyncListeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private emitComparisonStatus(
    clientRunId: string,
    status: RecordPersistenceStatus,
    backendId?: string,
  ): void {
    for (const listener of this.comparisonSyncListeners) {
      listener(clientRunId, status, backendId);
    }
  }

  getConnectionStatus(): BackendConnectionStatus {
    if (!this.client.isConfigured) return 'offline';
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return 'offline';
    }
    if (this.isFlushing) return 'syncing';
    if (!this.backendReachable) {
      if (this.lastError && this.consecutiveFailures >= MAX_AUTO_RETRIES) {
        return 'error';
      }
      return 'offline';
    }
    if (this.eventQueue.length > 0 || this.comparisonQueue.length > 0) {
      return this.lastError ? 'error' : 'pending';
    }
    return 'connected';
  }

  getSnapshot(): SyncStateSnapshot {
    const sessions = this.sessionOrder
      .map((id) => this.sessionsById.get(id))
      .filter((s): s is TrackedSessionRecord => s !== undefined)
      .map((s) => ({ ...s, classCounts: { ...s.classCounts } }));

    return {
      connectionStatus: this.getConnectionStatus(),
      backendConfigured: this.client.isConfigured,
      activeLocalSessionId: this.activeLocalSessionId,
      pendingEventCount: this.eventQueue.length,
      pendingComparisonCount: this.comparisonQueue.length,
      droppedQueueEvents: this.droppedQueueEvents,
      lastSyncedAtIso: this.lastSyncedAtIso,
      lastError: this.lastError,
      sessions,
    };
  }

  getActiveLocalSessionId(): string | null {
    return this.activeLocalSessionId;
  }

  /**
   * Probes GET /health/ready. Never reports "connected" unless HTTP 200 & status === 'ready'.
   */
  async checkConnection(): Promise<boolean> {
    if (!this.client.isConfigured) {
      this.backendReachable = false;
      this.emit();
      return false;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.backendReachable = false;
      this.lastError = 'Browser is offline.';
      this.emit();
      return false;
    }

    try {
      const res = await this.client.checkHealthReady();
      const ready = res.status === 'ready' && res.database === 'connected';
      this.backendReachable = ready;
      if (ready) {
        this.lastError = null;
        this.consecutiveFailures = 0;
        this.nextRetryAtMs = 0;
      } else {
        this.lastError = 'Backend database is not ready.';
      }
      this.emit();
      return ready;
    } catch (err) {
      this.backendReachable = false;
      this.lastError =
        err instanceof Error ? err.message : 'Backend health check failed.';
      this.emit();
      return false;
    }
  }

  /**
   * Starts a tracked analysis session only when a real analysis run begins.
   * Safe against duplicate rapid clicks and completely non-blocking.
   */
  ensureActiveSession(input: StartSessionInput): string {
    if (this.activeLocalSessionId) {
      const existing = this.sessionsById.get(this.activeLocalSessionId);
      if (existing && existing.endedAtIso === null) {
        return this.activeLocalSessionId;
      }
    }

    const localId = generateUuidV4();
    const record: TrackedSessionRecord = {
      localId,
      backendSessionId: null,
      sourceType: input.sourceType,
      sourceLabel: input.sourceLabel,
      detectorMethod: input.detectorMethod,
      modelName: input.modelName,
      modelVersion: input.modelVersion,
      executionProvider: input.executionProvider,
      videoWidth: input.videoWidth,
      videoHeight: input.videoHeight,
      startedAtIso: new Date().toISOString(),
      endedAtIso: null,
      totalProcessedFrames: 0,
      totalDetections: 0,
      totalCounted: 0,
      positiveDirectionCount: 0,
      negativeDirectionCount: 0,
      classCounts: createEmptyClassCounts(),
      averageProcessingFps: 0,
      averagePipelineLatencyMs: 0,
      p95PipelineLatencyMs: 0,
      estimatedDroppedFrames: 0,
      averageRoadOccupancyPct: input.detectorMethod === 'yolox' ? null : 0,
      persistenceStatus: this.client.isConfigured ? 'pending' : 'local',
      persistedEventCount: 0,
      lastError: null,
    };

    this.sessionsById.set(localId, record);
    this.sessionOrder.unshift(localId);
    this.sessionCreateInputs.set(localId, input);
    this.activeLocalSessionId = localId;

    // Trim oldest inactive sessions to keep browser memory bounded
    while (this.sessionOrder.length > MAX_SESSIONS_RETAINED) {
      const oldest = this.sessionOrder.pop();
      if (oldest && oldest !== this.activeLocalSessionId) {
        this.sessionsById.delete(oldest);
        this.sessionTokens.delete(oldest);
        this.sessionCreateInputs.delete(oldest);
      }
    }

    this.emit();
    void this.ensureBackendSessionCreated(localId);
    return localId;
  }

  private async ensureBackendSessionCreated(localId: string): Promise<void> {
    if (!this.client.isConfigured) return;
    const record = this.sessionsById.get(localId);
    if (!record || record.backendSessionId) return;

    const existingPromise = this.sessionCreateInFlight.get(localId);
    if (existingPromise) {
      await existingPromise;
      return;
    }

    const input = this.sessionCreateInputs.get(localId);
    if (!input) return;

    const promise = (async () => {
      try {
        const payload: SessionCreatePayload = {
          source_type: input.sourceType,
          source_label: input.sourceLabel,
          detector_method: input.detectorMethod,
          model_name: input.modelName,
          model_version: input.modelVersion,
          execution_provider: input.executionProvider,
          video_width: input.videoWidth,
          video_height: input.videoHeight,
          settings_json: input.settingsJson,
          started_at: record.startedAtIso,
        };
        const created = await this.sessionsApi.createSession(payload);
        record.backendSessionId = created.session.id;
        record.persistenceStatus = 'saved';
        record.lastError = null;
        this.sessionTokens.set(localId, created.access_token);
        this.backendReachable = true;
        this.consecutiveFailures = 0;
        this.lastSyncedAtIso = new Date().toISOString();
        this.lastError = null;
      } catch (err) {
        this.handleNetworkFailure(err);
        record.persistenceStatus =
          err instanceof ApiClientError && !err.retryable ? 'error' : 'local';
        record.lastError =
          err instanceof Error ? err.message : 'Unable to persist session.';
      } finally {
        this.sessionCreateInFlight.delete(localId);
        this.emit();
      }
    })();

    this.sessionCreateInFlight.set(localId, promise);
    await promise;
  }

  /**
   * Updates local stats for the active session and optionally pushes a PATCH update.
   */
  updateActiveSessionStats(
    stats: SessionStatsSnapshot,
    pushRemote = false,
  ): void {
    const localId = this.activeLocalSessionId;
    if (!localId) return;
    const record = this.sessionsById.get(localId);
    if (!record) return;

    record.executionProvider = stats.executionProvider ?? record.executionProvider;
    record.totalProcessedFrames = stats.totalProcessedFrames;
    record.totalDetections = stats.totalDetections;
    record.totalCounted = stats.totalCounted;
    record.positiveDirectionCount = stats.positiveDirectionCount;
    record.negativeDirectionCount = stats.negativeDirectionCount;
    record.classCounts = { ...stats.classCounts };
    record.averageProcessingFps = stats.averageProcessingFps;
    record.averagePipelineLatencyMs = stats.averagePipelineLatencyMs;
    record.p95PipelineLatencyMs = stats.p95PipelineLatencyMs;
    record.estimatedDroppedFrames = stats.estimatedDroppedFrames;
    record.averageRoadOccupancyPct =
      record.detectorMethod === 'yolox' ? null : stats.averageRoadOccupancyPct;

    this.emit();

    if (pushRemote && record.backendSessionId) {
      const token = this.sessionTokens.get(localId);
      if (token) {
        const patch: SessionUpdatePayload = {
          execution_provider: record.executionProvider,
          total_processed_frames: record.totalProcessedFrames,
          total_detections: record.totalDetections,
          total_counted: record.totalCounted,
          positive_direction_count: record.positiveDirectionCount,
          negative_direction_count: record.negativeDirectionCount,
          average_processing_fps: Number(record.averageProcessingFps.toFixed(2)),
          average_pipeline_latency_ms: Number(
            record.averagePipelineLatencyMs.toFixed(2),
          ),
          p95_pipeline_latency_ms: Number(record.p95PipelineLatencyMs.toFixed(2)),
          estimated_dropped_frames: record.estimatedDroppedFrames,
          average_road_occupancy_pct: record.averageRoadOccupancyPct,
        };
        void this.sessionsApi
          .updateSession(record.backendSessionId, token, patch)
          .then(() => {
            this.backendReachable = true;
            this.lastSyncedAtIso = new Date().toISOString();
            record.persistenceStatus = 'saved';
            this.emit();
          })
          .catch((err) => {
            this.handleNetworkFailure(err);
            this.emit();
          });
      }
    }
  }

  /**
   * Enqueues newly counted crossing events with stable client UUIDs for batched sync.
   */
  enqueueCountedEvents(events: readonly CountedVehicleEvent[]): void {
    if (events.length === 0 || !this.activeLocalSessionId) return;
    const localSessionId = this.activeLocalSessionId;

    for (const ev of events) {
      const payload = toVehicleEventPayload(ev);
      if (this.eventQueue.length >= MAX_EVENT_QUEUE_SIZE) {
        this.eventQueue.shift();
        this.droppedQueueEvents += 1;
      }
      this.eventQueue.push({ localSessionId, payload });
    }

    this.emit();

    if (this.eventQueue.length >= EVENT_BATCH_SIZE) {
      void this.flushPending();
    }
  }

  /**
   * Completes the current active session (on reset, restart, source switch, detector
   * switch, or video end) so unrelated analytics are never mixed into one session.
   */
  async completeActiveSession(
    finalStats?: SessionStatsSnapshot,
    options?: { keepalive?: boolean },
  ): Promise<void> {
    const localId = this.activeLocalSessionId;
    if (!localId) return;

    if (finalStats) {
      this.updateActiveSessionStats(finalStats, false);
    }

    const record = this.sessionsById.get(localId);
    this.activeLocalSessionId = null;

    if (!record) {
      this.emit();
      return;
    }

    // Discard zero-frame sessions that never processed a frame
    if (record.totalProcessedFrames <= 0 && !record.backendSessionId) {
      this.sessionsById.delete(localId);
      const idx = this.sessionOrder.indexOf(localId);
      if (idx >= 0) this.sessionOrder.splice(idx, 1);
      this.sessionCreateInputs.delete(localId);
      this.emit();
      return;
    }

    record.endedAtIso = new Date().toISOString();
    this.emit();

    // Flush queued events first, then mark completed on backend
    await this.flushPending({ force: true, keepalive: options?.keepalive });

    if (record.backendSessionId) {
      const token = this.sessionTokens.get(localId);
      if (token) {
        try {
          await this.sessionsApi.completeSession(
            record.backendSessionId,
            token,
            {
              execution_provider: record.executionProvider,
              total_processed_frames: record.totalProcessedFrames,
              total_detections: record.totalDetections,
              total_counted: record.totalCounted,
              positive_direction_count: record.positiveDirectionCount,
              negative_direction_count: record.negativeDirectionCount,
              average_processing_fps: Number(record.averageProcessingFps.toFixed(2)),
              average_pipeline_latency_ms: Number(
                record.averagePipelineLatencyMs.toFixed(2),
              ),
              p95_pipeline_latency_ms: Number(
                record.p95PipelineLatencyMs.toFixed(2),
              ),
              estimated_dropped_frames: record.estimatedDroppedFrames,
              average_road_occupancy_pct: record.averageRoadOccupancyPct,
              ended_at: record.endedAtIso,
            },
            options?.keepalive ?? false,
          );
          record.persistenceStatus = 'saved';
          this.backendReachable = true;
          this.lastSyncedAtIso = new Date().toISOString();
        } catch (err) {
          this.handleNetworkFailure(err);
          record.persistenceStatus = 'pending';
        } finally {
          this.emit();
        }
      }
    }
  }

  /**
   * Queues and attempts to persist a Comparison Lab record without blocking local UI.
   */
  persistComparisonRun(
    record: ComparisonRunRecord,
    fallbackSessionInput?: StartSessionInput,
  ): void {
    let targetLocalId = this.activeLocalSessionId ?? this.sessionOrder[0] ?? null;
    if (!targetLocalId && fallbackSessionInput) {
      targetLocalId = this.ensureActiveSession(fallbackSessionInput);
    }

    if (!this.client.isConfigured) {
      this.emitComparisonStatus(record.id, 'local');
      return;
    }

    this.emitComparisonStatus(record.id, 'pending');
    this.comparisonQueue.push({
      localSessionId: targetLocalId,
      record,
      attempts: 0,
    });
    this.emit();
    void this.flushPending({ force: true });
  }

  /**
   * Deletes a persisted comparison run if synced to backend.
   */
  async deletePersistedComparisonRun(
    backendRunId: string | undefined,
    localSessionId?: string | null,
  ): Promise<void> {
    if (!backendRunId || !this.client.isConfigured) return;
    const candidateSessionIds = localSessionId
      ? [localSessionId, ...this.sessionOrder]
      : [...this.sessionOrder];
    for (const lid of candidateSessionIds) {
      const token = this.sessionTokens.get(lid);
      if (!token) continue;
      try {
        await this.comparisonsApi.deleteRun(backendRunId, token);
        return;
      } catch (err) {
        if (err instanceof ApiClientError && (err.status === 403 || err.status === 404)) {
          continue;
        }
        return;
      }
    }
  }

  /**
   * Fetches a live aggregated summary for an authorized session from the backend.
   */
  async fetchSessionSummary(localId: string): Promise<SessionSummaryDto | null> {
    const record = this.sessionsById.get(localId);
    const token = this.sessionTokens.get(localId);
    if (!record?.backendSessionId || !token || !this.client.isConfigured) {
      return null;
    }
    const summary = await this.sessionsApi.getSessionSummary(
      record.backendSessionId,
      token,
    );
    record.persistedEventCount = summary.persisted_event_count;
    record.totalCounted = Math.max(record.totalCounted, summary.total_counted);
    this.backendReachable = true;
    this.lastSyncedAtIso = new Date().toISOString();
    this.emit();
    return summary;
  }

  /**
   * Deletes a session locally and on the backend (with ownership Bearer token).
   */
  async deleteSession(localId: string): Promise<void> {
    const record = this.sessionsById.get(localId);
    const token = this.sessionTokens.get(localId);

    if (record?.backendSessionId && token && this.client.isConfigured) {
      try {
        await this.sessionsApi.deleteSession(record.backendSessionId, token);
      } catch (err) {
        // Ignore 404 (already deleted) or offline failures when removing local history entry
        if (err instanceof ApiClientError && err.status !== 404 && !err.retryable) {
          throw err;
        }
      }
    }

    this.eventQueue = this.eventQueue.filter(
      (item) => item.localSessionId !== localId,
    );
    this.comparisonQueue = this.comparisonQueue.filter(
      (item) => item.localSessionId !== localId,
    );
    this.sessionsById.delete(localId);
    this.sessionTokens.delete(localId);
    this.sessionCreateInputs.delete(localId);
    const idx = this.sessionOrder.indexOf(localId);
    if (idx >= 0) this.sessionOrder.splice(idx, 1);
    if (this.activeLocalSessionId === localId) {
      this.activeLocalSessionId = null;
    }
    this.emit();
  }

  /**
   * Manual retry/sync entry point resetting backoff and flushing all queued records.
   */
  async retrySync(): Promise<void> {
    this.consecutiveFailures = 0;
    this.nextRetryAtMs = 0;
    this.lastError = null;
    const online = await this.checkConnection();
    if (!online) return;
    await this.flushPending({ force: true });
  }

  /**
   * Flushes queued vehicle events and comparison runs with bounded retry & backoff.
   */
  async flushPending(options?: {
    force?: boolean;
    keepalive?: boolean;
  }): Promise<void> {
    if (!this.client.isConfigured || this.isFlushing) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.backendReachable = false;
      this.emit();
      return;
    }

    const now = Date.now();
    if (!options?.force) {
      if (this.consecutiveFailures >= MAX_AUTO_RETRIES) return;
      if (now < this.nextRetryAtMs) return;
    }

    if (this.eventQueue.length === 0 && this.comparisonQueue.length === 0) {
      return;
    }

    this.isFlushing = true;
    this.emit();

    try {
      // 1. Flush queued events grouped by localSessionId in batches <= 100
      while (this.eventQueue.length > 0) {
        const targetLocalId = this.eventQueue[0].localSessionId;
        const session = this.sessionsById.get(targetLocalId);
        if (!session) {
          this.eventQueue = this.eventQueue.filter(
            (e) => e.localSessionId !== targetLocalId,
          );
          continue;
        }

        if (!session.backendSessionId) {
          await this.ensureBackendSessionCreated(targetLocalId);
        }

        const backendId = session.backendSessionId;
        const token = this.sessionTokens.get(targetLocalId);
        if (!backendId || !token) {
          break;
        }

        const batchItems: QueuedEventItem[] = [];
        for (const item of this.eventQueue) {
          if (item.localSessionId === targetLocalId) {
            batchItems.push(item);
            if (batchItems.length >= EVENT_BATCH_SIZE) break;
          }
        }

        try {
          const res = await this.eventsApi.ingestBatch(
            backendId,
            token,
            batchItems.map((b) => b.payload),
            options?.keepalive ?? false,
          );
          const sentIds = new Set(
            batchItems.map((b) => b.payload.client_event_id),
          );
          this.eventQueue = this.eventQueue.filter(
            (item) =>
              item.localSessionId !== targetLocalId ||
              !sentIds.has(item.payload.client_event_id),
          );
          session.persistedEventCount += res.accepted;
          session.persistenceStatus = 'saved';
          this.backendReachable = true;
          this.consecutiveFailures = 0;
          this.nextRetryAtMs = 0;
          this.lastSyncedAtIso = new Date().toISOString();
          this.lastError = null;
        } catch (err) {
          if (err instanceof ApiClientError && !err.retryable) {
            // Permanent validation / 401 / 403 / 404 error: drop invalid batch instead of infinite retries
            const failedIds = new Set(
              batchItems.map((b) => b.payload.client_event_id),
            );
            this.eventQueue = this.eventQueue.filter(
              (item) =>
                item.localSessionId !== targetLocalId ||
                !failedIds.has(item.payload.client_event_id),
            );
            this.lastError = err.message;
            session.lastError = err.message;
            session.persistenceStatus = 'error';
            continue;
          }
          this.handleNetworkFailure(err);
          break;
        }
      }

      // 2. Flush queued Comparison Lab runs
      const remainingComparisons: QueuedComparisonItem[] = [];
      for (const item of this.comparisonQueue) {
        const lid = item.localSessionId;
        if (!lid) {
          this.emitComparisonStatus(item.record.id, 'local');
          continue;
        }
        const session = this.sessionsById.get(lid);
        if (!session) {
          this.emitComparisonStatus(item.record.id, 'local');
          continue;
        }
        if (!session.backendSessionId) {
          await this.ensureBackendSessionCreated(lid);
        }
        const backendId = session.backendSessionId;
        const token = this.sessionTokens.get(lid);
        if (!backendId || !token) {
          remainingComparisons.push(item);
          continue;
        }

        try {
          const saved = await this.comparisonsApi.persistRun(
            token,
            toComparisonRunPayload(item.record, backendId),
          );
          this.emitComparisonStatus(item.record.id, 'saved', saved.id);
          this.backendReachable = true;
          this.consecutiveFailures = 0;
          this.nextRetryAtMs = 0;
          this.lastSyncedAtIso = new Date().toISOString();
          this.lastError = null;
        } catch (err) {
          if (err instanceof ApiClientError && !err.retryable) {
            this.emitComparisonStatus(item.record.id, 'error');
            this.lastError = err.message;
            continue;
          }
          item.attempts += 1;
          this.handleNetworkFailure(err);
          remainingComparisons.push(item);
        }
      }
      this.comparisonQueue = remainingComparisons;
    } finally {
      this.isFlushing = false;
      this.emit();
    }
  }

  private handleNetworkFailure(err: unknown): void {
    this.consecutiveFailures += 1;
    const backoff = Math.min(
      30_000,
      BASE_BACKOFF_MS * 2 ** Math.min(this.consecutiveFailures - 1, 5),
    );
    this.nextRetryAtMs = Date.now() + backoff;
    if (err instanceof ApiClientError) {
      this.lastError = err.message;
      if (err.status === 0 || err.status >= 500) {
        this.backendReachable = false;
      }
    } else if (err instanceof Error) {
      this.lastError = err.message;
      this.backendReachable = false;
    } else {
      this.lastError = 'Backend synchronization failed.';
      this.backendReachable = false;
    }
  }

  /**
   * Best-effort page-unload flush using fetch keepalive. Does NOT guarantee delivery
   * across browser crashes or hard network drops.
   */
  flushBestEffortOnUnload(): void {
    if (!this.client.isConfigured) return;
    if (this.eventQueue.length > 0) {
      void this.flushPending({ force: true, keepalive: true });
    }
  }

  dispose(): void {
    if (this.flushTimer !== null) {
      globalThis.clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.listeners.clear();
    this.comparisonSyncListeners.clear();
  }
}

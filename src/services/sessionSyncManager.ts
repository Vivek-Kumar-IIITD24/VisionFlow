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
  generateSessionBearerToken,
  isValidSessionBearerToken,
} from './sessionCredentials';
import {
  SessionApiService,
  type BackendSourceType,
  type SessionCompletePayload,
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

export type ComparisonSyncStatus = 'local' | 'pending' | 'saved' | 'error';

export type RecordPersistenceStatus =
  | ComparisonSyncStatus
  | 'delete_pending';

export type SessionLifecycleState =
  | 'LOCAL_CREATED'
  | 'BACKEND_CREATING'
  | 'BACKEND_ACTIVE'
  | 'COMPLETING'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'DELETE_PENDING'
  | 'DELETED';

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
  lifecycleState: SessionLifecycleState;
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
  pendingCompletionCount: number;
  pendingDeleteCount: number;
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
 * Reliability, Privacy & Security design (Phase 3.1):
 * - Explicit per-session lifecycle state machine:
 *   LOCAL_CREATED -> BACKEND_CREATING -> BACKEND_ACTIVE -> COMPLETING -> COMPLETED
 *   plus CANCELLED and ACTIVE -> DELETE_PENDING -> DELETED.
 * - Backend session creation is deferred until meaningful analysis activity
 *   (first processed frame, counted event, or comparison run) so zero-frame
 *   sessions never leak orphaned backend rows; if a backend row already exists
 *   or creation was in flight when cancelled, it is explicitly deleted.
 * - All in-flight creation, completion, and deletion promises are tracked and
 *   deduplicated so completion/deletion always reconcile with in-flight creation.
 * - Session Bearer tokens live exclusively in JS memory for the active browser tab
 *   (never written to localStorage/sessionStorage or query parameters). While a
 *   deletion is pending offline, the token is retained in memory until server
 *   confirmation (or permanent 404/401/403 cleanup), and is cleared immediately
 *   once deleted.
 * - Best-effort unload flush attempts pending events, comparison runs, stats,
 *   completions, and deletes using fetch keepalive, without falsely marking
 *   unconfirmed operations complete.
 */
export class SessionSyncManager {
  private readonly client: VisionFlowApiClient;
  private readonly sessionsApi: SessionApiService;
  private readonly eventsApi: EventApiService;
  private readonly comparisonsApi: ComparisonApiService;
  private readonly batchIntervalMs: number;
  private readonly tokenGenerator: () => string;

  // In-memory session token store keyed by localSessionId (never persisted to disk)
  private readonly sessionTokens = new Map<string, string>();
  private readonly sessionsById = new Map<string, TrackedSessionRecord>();
  private readonly sessionOrder: string[] = [];
  private readonly sessionCreateInputs = new Map<string, StartSessionInput>();
  // Frozen creation payloads keyed by localSessionId so retries always match the backend fingerprint
  private readonly sessionCreatePayloads = new Map<string, SessionCreatePayload>();
  // Tracks sessions for which a POST /api/v1/sessions attempt was transmitted over the network
  private readonly sessionCreateAttempted = new Set<string>();

  // Coordinated async operation trackers (deduplicated per localSessionId)
  private readonly sessionCreateInFlight = new Map<string, Promise<boolean>>();
  private readonly sessionCompleteInFlight = new Map<string, Promise<void>>();
  private readonly sessionDeleteInFlight = new Map<string, Promise<boolean>>();

  // Pending lifecycle work sets so flushPending() never returns early when queues are empty
  private readonly pendingStatsDirty = new Set<string>();
  private readonly pendingCompletions = new Set<string>();
  private readonly pendingDeletes = new Set<string>();
  private readonly permanentCreateFailures = new Set<string>();

  private activeLocalSessionId: string | null = null;
  private eventQueue: QueuedEventItem[] = [];
  private comparisonQueue: QueuedComparisonItem[] = [];
  private droppedQueueEvents = 0;

  private backendReachable = false;
  private isFlushing = false;
  private activeFlushPromise: Promise<void> | null = null;
  private currentFlushKeepalive = false;
  private rerunFlushRequested = false;
  private rerunFlushForce = false;
  private rerunFlushKeepalive = false;

  private consecutiveFailures = 0;
  private nextRetryAtMs = 0;
  private lastSyncedAtIso: string | null = null;
  private lastError: string | null = null;

  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<(snap: SyncStateSnapshot) => void>();
  private readonly comparisonSyncListeners = new Set<
    (clientRunId: string, status: ComparisonSyncStatus, backendId?: string) => void
  >();

  constructor(options?: {
    client?: VisionFlowApiClient;
    batchIntervalMs?: number;
    enableAutoTimer?: boolean;
    tokenGenerator?: () => string;
  }) {
    this.client = options?.client ?? new VisionFlowApiClient();
    this.sessionsApi = new SessionApiService(this.client);
    this.eventsApi = new EventApiService(this.client);
    this.comparisonsApi = new ComparisonApiService(this.client);
    this.batchIntervalMs = options?.batchIntervalMs ?? 2500;
    this.tokenGenerator = options?.tokenGenerator ?? generateSessionBearerToken;

    if (
      options?.enableAutoTimer !== false &&
      typeof globalThis.setInterval === 'function'
    ) {
      this.flushTimer = globalThis.setInterval(() => {
        if (this.hasPendingWork()) {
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
      status: ComparisonSyncStatus,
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
    status: ComparisonSyncStatus,
    backendId?: string,
  ): void {
    for (const listener of this.comparisonSyncListeners) {
      listener(clientRunId, status, backendId);
    }
  }

  private hasQueuedEventsForSession(localId: string): boolean {
    return this.eventQueue.some((item) => item.localSessionId === localId);
  }

  private hasQueuedComparisonsForSession(localId: string): boolean {
    return this.comparisonQueue.some((item) => item.localSessionId === localId);
  }

  private hasMeaningfulActivity(record: TrackedSessionRecord): boolean {
    return (
      record.totalProcessedFrames > 0 ||
      this.hasQueuedEventsForSession(record.localId) ||
      this.hasQueuedComparisonsForSession(record.localId)
    );
  }

  private getSessionsNeedingCreation(): TrackedSessionRecord[] {
    const needed: TrackedSessionRecord[] = [];
    for (const localId of this.sessionOrder) {
      const record = this.sessionsById.get(localId);
      if (!record) continue;
      if (record.backendSessionId) continue;
      if (this.pendingDeletes.has(localId)) continue;
      if (this.permanentCreateFailures.has(localId)) continue;
      if (
        record.lifecycleState === 'CANCELLED' ||
        record.lifecycleState === 'DELETED'
      ) {
        continue;
      }
      if (this.hasMeaningfulActivity(record)) {
        needed.push(record);
      }
    }
    return needed;
  }

  hasPendingWork(): boolean {
    if (!this.client.isConfigured) return false;
    return (
      this.eventQueue.length > 0 ||
      this.comparisonQueue.length > 0 ||
      this.pendingDeletes.size > 0 ||
      this.pendingCompletions.size > 0 ||
      this.pendingStatsDirty.size > 0 ||
      this.sessionCreateInFlight.size > 0 ||
      this.getSessionsNeedingCreation().length > 0
    );
  }

  /**
   * Non-sensitive inspection helper for tests to confirm in-memory token lifecycle
   * without ever exposing the raw secret token.
   */
  hasInMemoryToken(localId: string): boolean {
    return this.sessionTokens.has(localId);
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
    if (this.hasPendingWork()) {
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
      pendingCompletionCount: this.pendingCompletions.size,
      pendingDeleteCount: this.pendingDeletes.size,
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
   * Starts a local analysis session record when a real analysis run begins.
   *
   * By default, backend session creation is deferred until meaningful analysis
   * activity (first processed frame, counted event, or comparison run) so zero-frame
   * cancellations never create orphaned backend rows. Callers may pass
   * `{ eagerCreate: true }` if immediate creation is explicitly desired.
   */
  ensureActiveSession(
    input: StartSessionInput,
    options?: { eagerCreate?: boolean },
  ): string {
    if (this.activeLocalSessionId) {
      const existing = this.sessionsById.get(this.activeLocalSessionId);
      if (
        existing &&
        existing.endedAtIso === null &&
        existing.lifecycleState !== 'DELETE_PENDING' &&
        existing.lifecycleState !== 'DELETED' &&
        existing.lifecycleState !== 'CANCELLED'
      ) {
        return this.activeLocalSessionId;
      }
    }

    const localId = generateUuidV4();
    const clientToken = this.tokenGenerator();
    if (
      !isValidSessionBearerToken(clientToken) ||
      clientToken.toLowerCase() === localId.toLowerCase()
    ) {
      throw new Error('Generated session access token failed security validation.');
    }

    const record: TrackedSessionRecord = {
      localId,
      backendSessionId: null,
      lifecycleState: 'LOCAL_CREATED',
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

    // Store client-generated Bearer token in JS memory BEFORE any backend request
    this.sessionTokens.set(localId, clientToken);
    this.sessionsById.set(localId, record);
    this.sessionOrder.unshift(localId);
    this.sessionCreateInputs.set(localId, input);
    this.activeLocalSessionId = localId;

    this.trimInactiveSessions();

    this.emit();
    if (options?.eagerCreate && this.client.isConfigured) {
      void this.ensureBackendSessionCreated(localId);
    }
    return localId;
  }

  private trimInactiveSessions(): void {
    while (this.sessionOrder.length > MAX_SESSIONS_RETAINED) {
      // Find oldest completed/local session that has no pending lifecycle work
      let evictIndex = -1;
      for (let i = this.sessionOrder.length - 1; i >= 0; i -= 1) {
        const candidateId = this.sessionOrder[i];
        if (
          candidateId === this.activeLocalSessionId ||
          this.pendingDeletes.has(candidateId) ||
          this.pendingCompletions.has(candidateId) ||
          this.pendingStatsDirty.has(candidateId) ||
          this.sessionCreateInFlight.has(candidateId) ||
          this.hasQueuedEventsForSession(candidateId) ||
          this.hasQueuedComparisonsForSession(candidateId)
        ) {
          continue;
        }
        evictIndex = i;
        break;
      }
      if (evictIndex < 0) break;
      const [evicted] = this.sessionOrder.splice(evictIndex, 1);
      if (evicted) {
        this.sessionsById.delete(evicted);
        this.sessionTokens.delete(evicted);
        this.sessionCreateInputs.delete(evicted);
        this.sessionCreatePayloads.delete(evicted);
        this.sessionCreateAttempted.delete(evicted);
        this.permanentCreateFailures.delete(evicted);
      }
    }
  }

  private buildUpdatePayload(record: TrackedSessionRecord): SessionUpdatePayload {
    return {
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
      average_road_occupancy_pct:
        record.detectorMethod === 'yolox' ? null : record.averageRoadOccupancyPct,
    };
  }

  private buildCompletePayload(
    record: TrackedSessionRecord,
  ): SessionCompletePayload {
    return {
      ...this.buildUpdatePayload(record),
      ended_at: record.endedAtIso ?? new Date().toISOString(),
    };
  }

  private async ensureBackendSessionCreated(
    localId: string,
    options?: { keepalive?: boolean },
  ): Promise<boolean> {
    if (!this.client.isConfigured) return false;

    const record = this.sessionsById.get(localId);
    if (!record) return false;
    if (record.backendSessionId) return true;
    if (this.permanentCreateFailures.has(localId)) return false;
    if (
      record.lifecycleState === 'CANCELLED' ||
      record.lifecycleState === 'DELETED'
    ) {
      return false;
    }

    const existingPromise = this.sessionCreateInFlight.get(localId);
    if (existingPromise) {
      return existingPromise;
    }

    const input = this.sessionCreateInputs.get(localId);
    const clientToken = this.sessionTokens.get(localId);
    if (!input || !clientToken) return false;

    // Freeze the exact creation payload once so retries always match the backend fingerprint
    let payload = this.sessionCreatePayloads.get(localId);
    if (!payload) {
      payload = {
        source_type: input.sourceType,
        source_label: input.sourceLabel,
        detector_method: input.detectorMethod,
        model_name: input.modelName,
        model_version: input.modelVersion,
        execution_provider: record.executionProvider ?? input.executionProvider,
        video_width: input.videoWidth,
        video_height: input.videoHeight,
        settings_json: input.settingsJson,
        started_at: record.startedAtIso,
      };
      this.sessionCreatePayloads.set(localId, payload);
    }

    if (
      record.lifecycleState === 'LOCAL_CREATED' &&
      !this.pendingDeletes.has(localId)
    ) {
      record.lifecycleState = 'BACKEND_CREATING';
      record.persistenceStatus = 'pending';
      this.emit();
    }

    const frozenPayload = payload;
    const promise = (async (): Promise<boolean> => {
      this.sessionCreateAttempted.add(localId);
      try {
        const created = await this.sessionsApi.createSession(frozenPayload, {
          idempotencyKey: localId,
          token: clientToken,
          keepalive: options?.keepalive ?? false,
        });
        // Preserve original backend ID and never rotate the client-generated token
        record.backendSessionId = record.backendSessionId ?? created.session.id;
        record.lastError = null;
        this.backendReachable = true;
        this.consecutiveFailures = 0;
        this.nextRetryAtMs = 0;
        this.lastSyncedAtIso = new Date().toISOString();
        this.lastError = null;

        if (this.pendingDeletes.has(localId)) {
          record.lifecycleState = 'DELETE_PENDING';
          record.persistenceStatus = 'delete_pending';
        } else if (this.pendingCompletions.has(localId)) {
          record.lifecycleState = 'COMPLETING';
          record.persistenceStatus = 'pending';
        } else {
          record.lifecycleState = 'BACKEND_ACTIVE';
          record.persistenceStatus = 'saved';
          if (record.totalProcessedFrames > 0) {
            this.pendingStatsDirty.add(localId);
          }
        }
        return true;
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 410) {
          // Backend tombstone confirms this session was already permanently deleted
          this.backendReachable = true;
          this.consecutiveFailures = 0;
          this.nextRetryAtMs = 0;
          if (this.pendingDeletes.has(localId)) {
            record.lifecycleState = 'DELETED';
            this.removeLocalSessionRecord(localId);
            return false;
          }
          this.permanentCreateFailures.add(localId);
          this.pendingCompletions.delete(localId);
          this.pendingStatsDirty.delete(localId);
          record.lifecycleState = 'DELETED';
          record.persistenceStatus = 'error';
          record.lastError = err.message;
          this.lastError = err.message;
          return false;
        }

        const isPermanent = err instanceof ApiClientError && !err.retryable;
        if (isPermanent) {
          if (err.status === 422 || err.status === 400) {
            this.sessionCreateAttempted.delete(localId);
          }
          this.permanentCreateFailures.add(localId);
          record.persistenceStatus = 'error';
          this.pendingCompletions.delete(localId);
          this.pendingStatsDirty.delete(localId);
          this.lastError = err.message;
        } else {
          this.handleNetworkFailure(err);
          record.persistenceStatus = this.pendingDeletes.has(localId)
            ? 'delete_pending'
            : 'pending';
        }
        if (
          record.lifecycleState === 'BACKEND_CREATING' &&
          !this.pendingCompletions.has(localId) &&
          !this.pendingDeletes.has(localId)
        ) {
          record.lifecycleState = 'LOCAL_CREATED';
        }
        record.lastError =
          err instanceof Error ? err.message : 'Unable to persist session.';
        return false;
      } finally {
        this.sessionCreateInFlight.delete(localId);
        this.emit();
      }
    })();

    this.sessionCreateInFlight.set(localId, promise);
    return promise;
  }

  private applyStatsToRecord(
    record: TrackedSessionRecord,
    stats: SessionStatsSnapshot,
  ): void {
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
  }

  /**
   * Updates local stats for the active session, triggers deferred backend session
   * creation once the first frame is processed, and optionally pushes a PATCH update.
   */
  updateActiveSessionStats(
    stats: SessionStatsSnapshot,
    pushRemote = false,
  ): void {
    const localId = this.activeLocalSessionId;
    if (!localId) return;
    const record = this.sessionsById.get(localId);
    if (
      !record ||
      record.lifecycleState === 'DELETE_PENDING' ||
      record.lifecycleState === 'DELETED'
    ) {
      return;
    }

    this.applyStatsToRecord(record, stats);

    if (this.client.isConfigured && record.totalProcessedFrames > 0) {
      if (pushRemote) {
        this.pendingStatsDirty.add(localId);
      }
      if (!record.backendSessionId && !this.sessionCreateInFlight.has(localId)) {
        // Trigger deferred creation once meaningful processing starts
        void this.ensureBackendSessionCreated(localId);
      } else if (pushRemote && record.backendSessionId) {
        void this.syncSessionStats(localId, false);
      }
    }

    this.emit();
  }

  private async syncSessionStats(
    localId: string,
    keepalive: boolean,
  ): Promise<boolean> {
    const record = this.sessionsById.get(localId);
    if (!record || !record.backendSessionId) return false;
    if (this.pendingDeletes.has(localId)) {
      this.pendingStatsDirty.delete(localId);
      return false;
    }
    const token = this.sessionTokens.get(localId);
    if (!token) return false;

    try {
      await this.sessionsApi.updateSession(
        record.backendSessionId,
        token,
        this.buildUpdatePayload(record),
        keepalive,
      );
      this.pendingStatsDirty.delete(localId);
      this.backendReachable = true;
      this.consecutiveFailures = 0;
      this.nextRetryAtMs = 0;
      this.lastSyncedAtIso = new Date().toISOString();
      this.lastError = null;
      if (record.lifecycleState === 'BACKEND_ACTIVE') {
        record.persistenceStatus = 'saved';
      }
      record.lastError = null;
      return true;
    } catch (err) {
      if (err instanceof ApiClientError && !err.retryable) {
        this.pendingStatsDirty.delete(localId);
        record.lastError = err.message;
        record.persistenceStatus = 'error';
        return false;
      }
      this.pendingStatsDirty.add(localId);
      this.handleNetworkFailure(err);
      return false;
    }
  }

  /**
   * Enqueues newly counted crossing events with stable client UUIDs for batched sync.
   */
  enqueueCountedEvents(events: readonly CountedVehicleEvent[]): void {
    if (events.length === 0 || !this.activeLocalSessionId) return;
    const localSessionId = this.activeLocalSessionId;
    const record = this.sessionsById.get(localSessionId);
    if (!record || this.pendingDeletes.has(localSessionId)) return;

    for (const ev of events) {
      const payload = toVehicleEventPayload(ev);
      if (this.eventQueue.length >= MAX_EVENT_QUEUE_SIZE) {
        this.eventQueue.shift();
        this.droppedQueueEvents += 1;
      }
      this.eventQueue.push({ localSessionId, payload });
    }

    this.emit();

    if (
      this.client.isConfigured &&
      !record.backendSessionId &&
      !this.sessionCreateInFlight.has(localSessionId)
    ) {
      void this.ensureBackendSessionCreated(localSessionId);
    }

    if (this.eventQueue.length >= EVENT_BATCH_SIZE) {
      void this.flushPending();
    }
  }

  /**
   * Completes the current active session (on reset, restart, source switch, detector
   * switch, or video end) so unrelated analytics are never mixed into one session.
   *
   * Coordinates with any in-flight backend creation promise, reconciles zero-frame
   * sessions so no orphaned backend row remains, and keeps completion retryable if
   * the network fails.
   */
  async completeActiveSession(
    finalStats?: SessionStatsSnapshot,
    options?: { keepalive?: boolean },
  ): Promise<void> {
    const localId = this.activeLocalSessionId;
    if (!localId) return;

    this.activeLocalSessionId = null;
    await this.completeSessionById(localId, finalStats, options);
  }

  private async completeSessionById(
    localId: string,
    finalStats?: SessionStatsSnapshot,
    options?: { keepalive?: boolean },
  ): Promise<void> {
    const existingCompletion = this.sessionCompleteInFlight.get(localId);
    if (existingCompletion) {
      await existingCompletion;
      return;
    }

    const record = this.sessionsById.get(localId);
    if (!record) {
      this.emit();
      return;
    }
    if (
      record.lifecycleState === 'COMPLETED' ||
      record.lifecycleState === 'CANCELLED' ||
      record.lifecycleState === 'DELETED' ||
      record.lifecycleState === 'DELETE_PENDING'
    ) {
      this.emit();
      return;
    }

    if (finalStats) {
      this.applyStatsToRecord(record, finalStats);
    }

    // Zero-frame session handling: never leave an orphaned backend row
    if (!this.hasMeaningfulActivity(record)) {
      if (
        record.backendSessionId ||
        this.sessionCreateInFlight.has(localId) ||
        (this.sessionCreateAttempted.has(localId) &&
          !this.permanentCreateFailures.has(localId))
      ) {
        await this.deleteSession(localId, { keepalive: options?.keepalive });
        return;
      }
      record.lifecycleState = 'CANCELLED';
      this.removeLocalSessionRecord(localId);
      this.emit();
      return;
    }

    record.endedAtIso ??= new Date().toISOString();

    if (!this.client.isConfigured) {
      record.lifecycleState = 'COMPLETED';
      record.persistenceStatus = 'local';
      this.emit();
      return;
    }

    record.lifecycleState = 'COMPLETING';
    record.persistenceStatus = 'pending';
    this.pendingCompletions.add(localId);
    this.pendingStatsDirty.delete(localId);
    this.emit();

    const promise = (async () => {
      try {
        await this.flushPending({
          force: true,
          keepalive: options?.keepalive,
        });
      } finally {
        this.sessionCompleteInFlight.delete(localId);
        this.emit();
      }
    })();

    this.sessionCompleteInFlight.set(localId, promise);
    await promise;
  }

  private async finalizeSessionOnBackend(
    localId: string,
    keepalive: boolean,
  ): Promise<boolean> {
    const record = this.sessionsById.get(localId);
    if (!record) {
      this.pendingCompletions.delete(localId);
      return false;
    }
    if (this.pendingDeletes.has(localId)) {
      this.pendingCompletions.delete(localId);
      return false;
    }

    if (!record.backendSessionId) {
      const created = await this.ensureBackendSessionCreated(localId, {
        keepalive,
      });
      if (!created || !record.backendSessionId) {
        return false;
      }
    }

    const token = this.sessionTokens.get(localId);
    if (!token) {
      this.pendingCompletions.delete(localId);
      return false;
    }

    try {
      await this.sessionsApi.completeSession(
        record.backendSessionId,
        token,
        this.buildCompletePayload(record),
        keepalive,
      );
      this.pendingCompletions.delete(localId);
      this.pendingStatsDirty.delete(localId);
      if (this.activeLocalSessionId === localId) {
        this.activeLocalSessionId = null;
      }
      record.lifecycleState = 'COMPLETED';
      record.persistenceStatus = 'saved';
      record.lastError = null;
      this.backendReachable = true;
      this.consecutiveFailures = 0;
      this.nextRetryAtMs = 0;
      this.lastSyncedAtIso = new Date().toISOString();
      this.lastError = null;
      return true;
    } catch (err) {
      if (err instanceof ApiClientError && !err.retryable) {
        this.pendingCompletions.delete(localId);
        record.persistenceStatus = 'error';
        record.lastError = err.message;
        this.lastError = err.message;
        return false;
      }
      // Retryable error: keep in pendingCompletions and do NOT falsely mark COMPLETED
      this.handleNetworkFailure(err);
      record.lifecycleState = 'COMPLETING';
      record.persistenceStatus = 'pending';
      record.lastError =
        err instanceof Error ? err.message : 'Unable to finalize session.';
      return false;
    }
  }

  /**
   * Queues and attempts to persist a Comparison Lab record without blocking local UI.
   */
  persistComparisonRun(
    record: ComparisonRunRecord,
    fallbackSessionInput?: StartSessionInput,
  ): void {
    let targetLocalId =
      this.activeLocalSessionId ??
      this.sessionOrder.find((id) => !this.pendingDeletes.has(id)) ??
      null;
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
        if (
          err instanceof ApiClientError &&
          (err.status === 403 || err.status === 404)
        ) {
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
    if (
      !record?.backendSessionId ||
      !token ||
      !this.client.isConfigured ||
      this.pendingDeletes.has(localId)
    ) {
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

  private removeLocalSessionRecord(localId: string): void {
    this.eventQueue = this.eventQueue.filter(
      (item) => item.localSessionId !== localId,
    );
    this.comparisonQueue = this.comparisonQueue.filter(
      (item) => item.localSessionId !== localId,
    );
    this.pendingCompletions.delete(localId);
    this.pendingStatsDirty.delete(localId);
    this.pendingDeletes.delete(localId);
    this.permanentCreateFailures.delete(localId);
    this.sessionsById.delete(localId);
    this.sessionTokens.delete(localId);
    this.sessionCreateInputs.delete(localId);
    this.sessionCreatePayloads.delete(localId);
    this.sessionCreateAttempted.delete(localId);
    const idx = this.sessionOrder.indexOf(localId);
    if (idx >= 0) this.sessionOrder.splice(idx, 1);
    if (this.activeLocalSessionId === localId) {
      this.activeLocalSessionId = null;
    }
  }

  /**
   * Safe session deletion with explicit ACTIVE -> DELETE_PENDING -> DELETED lifecycle.
   *
   * - Never claims a backend session is deleted until the server confirms (or returns 404).
   * - On retryable offline/network/5xx errors, retains the local session entry in
   *   DELETE_PENDING status and preserves the in-memory Bearer token so retry succeeds
   *   when connectivity returns (within the current tab).
   * - Clears local record, token, and queued events/comparisons immediately once confirmed.
   */
  async deleteSession(
    localId: string,
    options?: { keepalive?: boolean },
  ): Promise<boolean> {
    const existingDelete = this.sessionDeleteInFlight.get(localId);
    if (existingDelete) {
      return existingDelete;
    }

    const record = this.sessionsById.get(localId);
    if (!record) return true;

    if (this.activeLocalSessionId === localId) {
      this.activeLocalSessionId = null;
    }

    // Drop unsent child events/comparisons for a session being deleted
    this.eventQueue = this.eventQueue.filter(
      (item) => item.localSessionId !== localId,
    );
    for (const item of this.comparisonQueue) {
      if (item.localSessionId === localId) {
        this.emitComparisonStatus(item.record.id, 'local');
      }
    }
    this.comparisonQueue = this.comparisonQueue.filter(
      (item) => item.localSessionId !== localId,
    );
    this.pendingCompletions.delete(localId);
    this.pendingStatsDirty.delete(localId);

    const hasInFlightCreate = this.sessionCreateInFlight.has(localId);
    const hasUnconfirmedCreateAttempt =
      this.sessionCreateAttempted.has(localId) &&
      !this.permanentCreateFailures.has(localId);
    if (
      !this.client.isConfigured ||
      (!record.backendSessionId &&
        !hasInFlightCreate &&
        !hasUnconfirmedCreateAttempt)
    ) {
      record.lifecycleState = 'DELETED';
      this.removeLocalSessionRecord(localId);
      this.emit();
      return true;
    }

    // If a previous permanent auth error already invalidated the token, allow user to dismiss locally
    if (
      record.backendSessionId &&
      !this.sessionTokens.has(localId) &&
      record.persistenceStatus === 'error'
    ) {
      record.lifecycleState = 'DELETED';
      this.removeLocalSessionRecord(localId);
      this.emit();
      return true;
    }

    record.lifecycleState = 'DELETE_PENDING';
    record.persistenceStatus = 'delete_pending';
    this.pendingDeletes.add(localId);
    this.emit();

    const promise = (async (): Promise<boolean> => {
      try {
        return await this.executePendingDelete(
          localId,
          options?.keepalive ?? false,
        );
      } finally {
        this.sessionDeleteInFlight.delete(localId);
        this.emit();
      }
    })();

    this.sessionDeleteInFlight.set(localId, promise);
    return promise;
  }

  private async executePendingDelete(
    localId: string,
    keepalive: boolean,
  ): Promise<boolean> {
    const record = this.sessionsById.get(localId);
    if (!record) {
      this.pendingDeletes.delete(localId);
      return true;
    }

    const inFlightCreate = this.sessionCreateInFlight.get(localId);
    if (inFlightCreate) {
      await inFlightCreate;
    }

    // If a create attempt had a lost response / ambiguous network failure,
    // reconcile via idempotent replay first so any committed backend row is deleted
    // and tombstoned rather than left orphaned.
    if (
      !record.backendSessionId &&
      this.sessionCreateAttempted.has(localId) &&
      !this.permanentCreateFailures.has(localId)
    ) {
      await this.ensureBackendSessionCreated(localId, { keepalive });
      if (!this.sessionsById.has(localId)) {
        // Already confirmed deleted via 410 Gone tombstone during reconcile
        return true;
      }
    }

    if (!record.backendSessionId) {
      if (this.permanentCreateFailures.has(localId)) {
        // Server definitively rejected creation — safe to remove locally
        record.lifecycleState = 'DELETED';
        this.removeLocalSessionRecord(localId);
        return true;
      }
      if (this.sessionCreateAttempted.has(localId)) {
        // Backend still unreachable; keep DELETE_PENDING & token until reconcile succeeds
        record.lifecycleState = 'DELETE_PENDING';
        record.persistenceStatus = 'delete_pending';
        return false;
      }
      // Backend creation was never transmitted — safe to remove locally
      record.lifecycleState = 'DELETED';
      this.removeLocalSessionRecord(localId);
      return true;
    }

    const token = this.sessionTokens.get(localId);
    if (!token) {
      this.pendingDeletes.delete(localId);
      record.persistenceStatus = 'error';
      record.lastError =
        'Session authorization token is unavailable; cannot confirm server deletion.';
      return false;
    }

    try {
      await this.sessionsApi.deleteSession(
        record.backendSessionId,
        token,
        keepalive,
      );
      record.lifecycleState = 'DELETED';
      this.removeLocalSessionRecord(localId);
      this.backendReachable = true;
      this.consecutiveFailures = 0;
      this.nextRetryAtMs = 0;
      this.lastSyncedAtIso = new Date().toISOString();
      this.lastError = null;
      return true;
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 404) {
        // Already absent on backend -> confirmed deleted
        record.lifecycleState = 'DELETED';
        this.removeLocalSessionRecord(localId);
        this.backendReachable = true;
        return true;
      }
      if (err instanceof ApiClientError && !err.retryable) {
        // Permanent 401/403/4xx: stop infinite retries and discard invalid token
        this.pendingDeletes.delete(localId);
        this.sessionTokens.delete(localId);
        record.persistenceStatus = 'error';
        record.lastError = err.message;
        this.lastError = err.message;
        return false;
      }
      // Retryable error: preserve record in DELETE_PENDING and retain token in memory
      this.handleNetworkFailure(err);
      record.lifecycleState = 'DELETE_PENDING';
      record.persistenceStatus = 'delete_pending';
      record.lastError =
        err instanceof Error
          ? err.message
          : 'Deletion pending backend connectivity.';
      return false;
    }
  }

  /**
   * Manual retry/sync entry point resetting backoff and flushing all pending lifecycle,
   * event, comparison, completion, and deletion operations.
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
   * Unified synchronization pipeline covering:
   * 1. Pending deletions (including zero-frame backend cleanups)
   * 2. Pending backend session creations (even with zero events/comparisons)
   * 3. Queued vehicle crossing events (idempotent batches)
   * 4. Queued Comparison Lab runs (idempotent upserts)
   * 5. Pending session stats updates (PATCH)
   * 6. Pending session completions (POST /complete)
   */
  async flushPending(options?: {
    force?: boolean;
    keepalive?: boolean;
  }): Promise<void> {
    if (!this.client.isConfigured) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.backendReachable = false;
      this.emit();
      return;
    }

    const force = options?.force ?? false;
    const keepalive = options?.keepalive ?? false;

    if (!force) {
      if (this.consecutiveFailures >= MAX_AUTO_RETRIES) return;
      if (Date.now() < this.nextRetryAtMs) return;
    }

    if (!this.hasPendingWork()) {
      return;
    }

    if (this.activeFlushPromise) {
      if (keepalive) {
        this.currentFlushKeepalive = true;
      }
      this.rerunFlushRequested = true;
      this.rerunFlushForce = this.rerunFlushForce || force;
      this.rerunFlushKeepalive = this.rerunFlushKeepalive || keepalive;
      await this.activeFlushPromise;
      return;
    }

    this.activeFlushPromise = this.runFlushLoop(force, keepalive);
    try {
      await this.activeFlushPromise;
    } finally {
      this.activeFlushPromise = null;
    }
  }

  private async runFlushLoop(
    initialForce: boolean,
    initialKeepalive: boolean,
  ): Promise<void> {
    let force = initialForce;
    this.currentFlushKeepalive = initialKeepalive;

    this.isFlushing = true;
    this.emit();

    try {
      let iterations = 0;
      const maxIterations = 4;
      do {
        this.rerunFlushRequested = false;
        this.rerunFlushForce = false;
        this.rerunFlushKeepalive = false;
        iterations += 1;

        const failuresBefore = this.consecutiveFailures;
        await this.executeFlushPass(force);

        if (
          !this.backendReachable ||
          this.consecutiveFailures > failuresBefore
        ) {
          break;
        }
        if (!this.rerunFlushRequested || iterations >= maxIterations) {
          break;
        }
        force = this.rerunFlushForce;
        this.currentFlushKeepalive =
          this.currentFlushKeepalive || this.rerunFlushKeepalive;
        if (!force && this.consecutiveFailures >= MAX_AUTO_RETRIES) {
          break;
        }
      } while (this.hasPendingWork());
    } finally {
      this.currentFlushKeepalive = false;
      this.isFlushing = false;
      this.emit();
    }
  }

  private async executeFlushPass(_force: boolean): Promise<void> {
    // 1. Reconcile pending deletions first (including zero-frame backend cleanups)
    for (const localId of Array.from(this.pendingDeletes)) {
      if (this.sessionDeleteInFlight.has(localId)) {
        await this.sessionDeleteInFlight.get(localId);
        continue;
      }
      const ok = await this.executePendingDelete(
        localId,
        this.currentFlushKeepalive,
      );
      if (!ok && !this.backendReachable) {
        return;
      }
    }

    // 2. Ensure backend sessions exist for any active/completed sessions with meaningful work
    //    (even when eventQueue and comparisonQueue are empty!)
    for (const inFlight of Array.from(this.sessionCreateInFlight.values())) {
      const ok = await inFlight;
      if (!ok && !this.backendReachable) {
        return;
      }
    }
    for (const session of this.getSessionsNeedingCreation()) {
      const ok = await this.ensureBackendSessionCreated(session.localId, {
        keepalive: this.currentFlushKeepalive,
      });
      if (!ok && !this.backendReachable) {
        return;
      }
    }

    // 3. Flush queued vehicle crossing events grouped by localSessionId
    while (this.eventQueue.length > 0) {
      const targetLocalId = this.eventQueue[0].localSessionId;
      const session = this.sessionsById.get(targetLocalId);
      if (!session || this.pendingDeletes.has(targetLocalId)) {
        this.eventQueue = this.eventQueue.filter(
          (e) => e.localSessionId !== targetLocalId,
        );
        continue;
      }

      if (!session.backendSessionId) {
        await this.ensureBackendSessionCreated(targetLocalId, {
          keepalive: this.currentFlushKeepalive,
        });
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
          this.currentFlushKeepalive,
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
        if (session.lifecycleState === 'BACKEND_ACTIVE') {
          session.persistenceStatus = 'saved';
        }
        this.backendReachable = true;
        this.consecutiveFailures = 0;
        this.nextRetryAtMs = 0;
        this.lastSyncedAtIso = new Date().toISOString();
        this.lastError = null;
      } catch (err) {
        if (err instanceof ApiClientError && !err.retryable) {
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
        return;
      }
    }

    // 4. Flush queued Comparison Lab runs
    const remainingComparisons: QueuedComparisonItem[] = [];
    for (const item of this.comparisonQueue) {
      const lid = item.localSessionId;
      if (!lid) {
        this.emitComparisonStatus(item.record.id, 'local');
        continue;
      }
      const session = this.sessionsById.get(lid);
      if (!session || this.pendingDeletes.has(lid)) {
        this.emitComparisonStatus(item.record.id, 'local');
        continue;
      }
      if (!session.backendSessionId) {
        await this.ensureBackendSessionCreated(lid, {
          keepalive: this.currentFlushKeepalive,
        });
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
          this.currentFlushKeepalive,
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

    // 5. Flush pending session stats PATCH updates (for active sessions not yet completing)
    for (const localId of Array.from(this.pendingStatsDirty)) {
      if (this.pendingCompletions.has(localId) || this.pendingDeletes.has(localId)) {
        this.pendingStatsDirty.delete(localId);
        continue;
      }
      const ok = await this.syncSessionStats(
        localId,
        this.currentFlushKeepalive,
      );
      if (!ok && !this.backendReachable) {
        return;
      }
    }

    // 6. Finalize pending session completions (POST /complete)
    for (const localId of Array.from(this.pendingCompletions)) {
      // Only finalize once all queued events for this session have been flushed
      if (this.hasQueuedEventsForSession(localId)) {
        continue;
      }
      const ok = await this.finalizeSessionOnBackend(
        localId,
        this.currentFlushKeepalive,
      );
      if (!ok && !this.backendReachable) {
        return;
      }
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
   * Unified best-effort synchronization triggered on pagehide/unload.
   *
   * Attempts (with fetch keepalive) to reconcile:
   * - in-flight or pending session creation
   * - queued vehicle events
   * - queued Comparison Lab runs
   * - final active session statistics
   * - active session completion (or zero-frame cleanup)
   * - pending session deletions
   *
   * Browser limitation: page unload network delivery is strictly best-effort and
   * cannot be guaranteed if the browser terminates the process or drops keepalive
   * requests. Unconfirmed work is NEVER falsely marked completed or cleared, so
   * if the page remains active (e.g., bfcache restore) foreground retries resume safely.
   */
  flushBestEffortOnUnload(finalStats?: SessionStatsSnapshot): Promise<void> {
    if (!this.client.isConfigured) return Promise.resolve();

    const activeId = this.activeLocalSessionId;
    if (activeId) {
      const record = this.sessionsById.get(activeId);
      if (record && !this.pendingDeletes.has(activeId)) {
        if (finalStats) {
          this.applyStatsToRecord(record, finalStats);
        }

        if (this.hasMeaningfulActivity(record)) {
          record.endedAtIso ??= new Date().toISOString();
          record.lifecycleState = 'COMPLETING';
          record.persistenceStatus = 'pending';
          this.pendingCompletions.add(activeId);
          this.pendingStatsDirty.add(activeId);
          this.emit();
        } else if (
          record.backendSessionId ||
          this.sessionCreateInFlight.has(activeId) ||
          (this.sessionCreateAttempted.has(activeId) &&
            !this.permanentCreateFailures.has(activeId))
        ) {
          this.pendingDeletes.add(activeId);
          record.lifecycleState = 'DELETE_PENDING';
          record.persistenceStatus = 'delete_pending';
          this.emit();
        }
      }
    }

    if (!this.hasPendingWork()) {
      return Promise.resolve();
    }

    return this.flushPending({ force: true, keepalive: true });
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

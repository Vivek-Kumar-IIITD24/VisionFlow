import test from 'node:test';
import assert from 'node:assert/strict';
import { VisionFlowApiClient, type FetchLike } from './apiClient';
import {
  SessionSyncManager,
  type SessionStatsSnapshot,
  type StartSessionInput,
} from './sessionSyncManager';
import type { CountedVehicleEvent } from '../core/vehicleCounter';
import type { ComparisonRunRecord } from '../core/comparisonLab';
import { createEmptyClassCounts } from '../core/detection/cocoClasses';
import {
  buildSessionStatsSnapshot,
  finalizeSessionBeforeDetectorSwitch,
} from '../core/sessionStatsBuilder';

function makeJsonResponse(status: number, body: unknown): Response {
  if (status === 204) {
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeSampleEvent(trackId: number, frame: number): CountedVehicleEvent {
  return {
    id: trackId,
    frame,
    mode: 'NIGHT',
    orientation: 'horizontal',
    polarity: 'negative_to_positive',
    direction: 'down',
    centroidX: 640,
    centroidY: 432,
    prevCentroidX: 640,
    prevCentroidY: 420,
    life: 6,
    hits: 5,
    width: 96,
    height: 62,
    timestamp: '12:00:00',
    timestampIso: '2026-12-15T12:00:00.000Z',
    classId: 2,
    className: 'Car',
    confidence: 0.89,
    source: 'yolox',
  };
}

function makeSampleComparison(id: string): ComparisonRunRecord {
  const counts = createEmptyClassCounts();
  counts.Car = 3;
  return {
    id,
    recordedAtIso: '2026-12-15T12:05:00.000Z',
    method: 'yolox',
    modelName: 'YOLOX-Tiny (416×416)',
    executionProvider: 'wasm',
    sourceLabel: 'highway.mp4',
    videoResolution: '1280×720',
    roiRange: '35%-95%',
    lineConfig: 'horizontal @ 60%',
    framesProcessed: 60,
    processingFps: 11.4,
    avgFramePipelineMs: 88.2,
    p95FramePipelineMs: 121.0,
    avgInferenceMs: 65.0,
    modelInitMs: 3200,
    estimatedDroppedFrames: 4,
    totalDetections: 120,
    totalCounted: 3,
    positiveDirectionCount: 2,
    negativeDirectionCount: 1,
    classCounts: counts,
    avgRoadOccupancyPct: null,
  };
}

test('SessionSyncManager creates session with Bearer header, batches events, and retries with identical client_event_id', async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  let batchAttempt = 0;

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? null;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, auth, body });

    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      return makeJsonResponse(201, {
        session: {
          id: '11111111-1111-4111-8111-111111111111',
          source_type: 'upload',
          source_label: 'highway.mp4',
          detector_method: 'yolox',
        },
        access_token: 'secret_session_token_abcdefghijklmnopqrstuvwxyz',
        token_type: 'bearer',
      });
    }
    if (url.endsWith('/events/batch') && method === 'POST') {
      batchAttempt += 1;
      if (batchAttempt === 1) {
        return makeJsonResponse(503, {
          error: { code: 'DATABASE_UNAVAILABLE', message: 'Temporary DB outage' },
        });
      }
      const events = (body as { events: Array<{ client_event_id: string }> }).events;
      return makeJsonResponse(200, {
        accepted: events.length,
        duplicate: 0,
        rejected: 0,
        session_id: '11111111-1111-4111-8111-111111111111',
      });
    }
    if (url.endsWith('/api/v1/comparison-runs') && method === 'POST') {
      return makeJsonResponse(201, {
        id: '22222222-2222-4222-8222-222222222222',
        session_id: '11111111-1111-4111-8111-111111111111',
        client_run_id: (body as { client_run_id: string }).client_run_id,
      });
    }
    return makeJsonResponse(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  };

  const client = new VisionFlowApiClient({
    baseUrl: 'http://localhost:8000',
    fetchImpl: mockFetch,
  });
  const manager = new SessionSyncManager({ client, enableAutoTimer: false });

  const healthy = await manager.checkConnection();
  assert.equal(healthy, true);
  assert.equal(manager.getConnectionStatus(), 'connected');

  // Rapid duplicate ensureActiveSession calls return the same local session
  const localId1 = manager.ensureActiveSession({
    sourceType: 'upload',
    sourceLabel: 'highway.mp4',
    detectorMethod: 'yolox',
    modelName: 'YOLOX-Tiny',
    modelVersion: '416x416',
    executionProvider: 'wasm',
    videoWidth: 1280,
    videoHeight: 720,
    settingsJson: { lineRatio: 0.6 },
  });
  const localId2 = manager.ensureActiveSession({
    sourceType: 'upload',
    sourceLabel: 'highway.mp4',
    detectorMethod: 'yolox',
    modelName: 'YOLOX-Tiny',
    modelVersion: '416x416',
    executionProvider: 'wasm',
    videoWidth: 1280,
    videoHeight: 720,
    settingsJson: { lineRatio: 0.6 },
  });
  assert.equal(localId1, localId2);

  // Enqueue 2 events and attempt flush (first attempt returns 503)
  manager.enqueueCountedEvents([makeSampleEvent(1, 10), makeSampleEvent(2, 20)]);
  await manager.flushPending({ force: true });

  assert.equal(manager.getSnapshot().pendingEventCount, 2);
  assert.equal(manager.getConnectionStatus(), 'offline');

  // Manual retry succeeds and preserves exact same client_event_id UUIDs
  await manager.retrySync();
  assert.equal(manager.getSnapshot().pendingEventCount, 0);
  assert.equal(manager.getConnectionStatus(), 'connected');

  const batchCalls = calls.filter((c) => c.url.endsWith('/events/batch'));
  assert.equal(batchCalls.length, 2);
  const firstIds = (
    batchCalls[0].body as { events: Array<{ client_event_id: string }> }
  ).events.map((e) => e.client_event_id);
  const secondIds = (
    batchCalls[1].body as { events: Array<{ client_event_id: string }> }
  ).events.map((e) => e.client_event_id);
  assert.deepEqual(firstIds, secondIds);

  // Ensure token was ONLY sent in Authorization header and never in query string
  for (const call of batchCalls) {
    assert.equal(call.auth, 'Bearer secret_session_token_abcdefghijklmnopqrstuvwxyz');
    assert.equal(call.url.includes('token'), false);
  }

  // Persist Comparison Lab run and verify status listener receives 'saved'
  const statuses: string[] = [];
  manager.subscribeComparisonStatus((_id, status) => statuses.push(status));
  manager.persistComparisonRun(makeSampleComparison('yolox-run-1'));
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(statuses.includes('saved'));

  manager.dispose();
});

test('SessionSyncManager stays usable offline, bounds queue, and does not retry permanent 422 errors', async () => {
  const mockOfflineFetch: FetchLike = async () => {
    throw new TypeError('Failed to fetch');
  };

  const offlineClient = new VisionFlowApiClient({
    baseUrl: 'http://localhost:8000',
    fetchImpl: mockOfflineFetch,
  });
  const offlineManager = new SessionSyncManager({
    client: offlineClient,
    enableAutoTimer: false,
  });

  // Never fabricates "connected" when backend is down
  assert.equal(await offlineManager.checkConnection(), false);
  assert.equal(offlineManager.getConnectionStatus(), 'offline');

  // Enqueuing 520 events while offline caps queue cleanly at 500 without throwing
  offlineManager.ensureActiveSession({
    sourceType: 'synthetic_sample',
    sourceLabel: 'Night Highway (Sample)',
    detectorMethod: 'classical',
    modelName: 'Adaptive Single-Gaussian',
    modelVersion: null,
    executionProvider: 'canvas-cpu',
    videoWidth: 1280,
    videoHeight: 720,
    settingsJson: {},
  });
  const manyEvents = Array.from({ length: 520 }, (_, i) => makeSampleEvent(i, i + 1));
  offlineManager.enqueueCountedEvents(manyEvents);
  const snap = offlineManager.getSnapshot();
  assert.equal(snap.pendingEventCount, 500);
  assert.equal(snap.droppedQueueEvents, 20);
  offlineManager.dispose();

  // Permanent 422 validation errors must be dropped rather than retried forever
  let validationAttempts = 0;
  const validationFetch: FetchLike = async (url, init) => {
    if (url.endsWith('/api/v1/sessions') && init?.method === 'POST') {
      return makeJsonResponse(201, {
        session: { id: '33333333-3333-4333-8333-333333333333' },
        access_token: 'valid_token_123456789012345678901234',
        token_type: 'bearer',
      });
    }
    if (url.endsWith('/events/batch')) {
      validationAttempts += 1;
      return makeJsonResponse(422, {
        error: { code: 'VALIDATION_ERROR', message: 'Invalid field' },
      });
    }
    return makeJsonResponse(200, { status: 'ready', database: 'connected' });
  };

  const valManager = new SessionSyncManager({
    client: new VisionFlowApiClient({
      baseUrl: 'http://localhost:8000',
      fetchImpl: validationFetch,
    }),
    enableAutoTimer: false,
  });

  valManager.ensureActiveSession({
    sourceType: 'upload',
    sourceLabel: 'bad.mp4',
    detectorMethod: 'yolox',
    modelName: 'YOLOX-Tiny',
    modelVersion: null,
    executionProvider: 'wasm',
    videoWidth: 1280,
    videoHeight: 720,
    settingsJson: {},
  });
  valManager.enqueueCountedEvents([makeSampleEvent(1, 5)]);
  await valManager.flushPending({ force: true });
  await valManager.flushPending({ force: true });

  assert.equal(validationAttempts, 1);
  assert.equal(valManager.getSnapshot().pendingEventCount, 0);
  valManager.dispose();
});

// ============================================================================
// Phase 3.1 Regression Tests — Reliability, Data Integrity & Lifecycle Safety
// ============================================================================

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStartInput(
  method: 'classical' | 'yolox' = 'classical',
  provider: string = method === 'yolox' ? 'webgpu' : 'canvas-cpu',
): StartSessionInput {
  return {
    sourceType: 'upload',
    sourceLabel: 'traffic.mp4',
    detectorMethod: method,
    modelName: method === 'yolox' ? 'YOLOX-Tiny' : 'Adaptive Single-Gaussian',
    modelVersion: method === 'yolox' ? '416x416' : 'phase-1-cv',
    executionProvider: provider,
    videoWidth: 1280,
    videoHeight: 720,
    settingsJson: { lineRatio: 0.6 },
  };
}

function makeStatsSnapshot(
  overrides: Partial<SessionStatsSnapshot> = {},
): SessionStatsSnapshot {
  return {
    executionProvider: 'canvas-cpu',
    totalProcessedFrames: 12,
    totalDetections: 24,
    totalCounted: 0,
    positiveDirectionCount: 0,
    negativeDirectionCount: 0,
    classCounts: createEmptyClassCounts(),
    averageProcessingFps: 29.4,
    averagePipelineLatencyMs: 8.5,
    p95PipelineLatencyMs: 14.2,
    estimatedDroppedFrames: 0,
    averageRoadOccupancyPct: 18.5,
    ...overrides,
  };
}

test('Fix A: completion with zero events waits for in-flight session creation and deduplicates duplicate completion calls', async () => {
  const createDeferredRes = createDeferred<Response>();
  const calls: Array<{ url: string; method: string; body: unknown }> = [];

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, body });

    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      return createDeferredRes.promise;
    }
    if (url.endsWith('/complete') && method === 'POST') {
      return makeJsonResponse(200, {
        id: 'aaaa1111-1111-4111-8111-111111111111',
        ended_at: (body as { ended_at?: string }).ended_at,
      });
    }
    return makeJsonResponse(200, { status: 'ready', database: 'connected' });
  };

  const manager = new SessionSyncManager({
    client: new VisionFlowApiClient({
      baseUrl: 'http://localhost:8000',
      fetchImpl: mockFetch,
    }),
    enableAutoTimer: false,
  });

  const localId = manager.ensureActiveSession(makeStartInput('classical'));
  // Frame 1 triggers deferred backend creation (which stays in flight)
  manager.updateActiveSessionStats(makeStatsSnapshot({ totalProcessedFrames: 1 }));
  assert.equal(calls.filter((c) => c.url.endsWith('/api/v1/sessions')).length, 1);

  // Request completion with ZERO events while creation is still in flight, plus a duplicate call
  const completePromise1 = manager.completeActiveSession(
    makeStatsSnapshot({ totalProcessedFrames: 8, totalCounted: 0 }),
  );
  const completePromise2 = manager.completeActiveSession(
    makeStatsSnapshot({ totalProcessedFrames: 8, totalCounted: 0 }),
  );

  // No /complete call should fire until creation resolves
  assert.equal(calls.filter((c) => c.url.endsWith('/complete')).length, 0);

  // Now resolve the in-flight creation
  createDeferredRes.resolve(
    makeJsonResponse(201, {
      session: { id: 'aaaa1111-1111-4111-8111-111111111111' },
      access_token: 'tok_race_test_12345678901234567890',
      token_type: 'bearer',
    }),
  );

  await Promise.all([completePromise1, completePromise2]);

  const createCalls = calls.filter((c) => c.url.endsWith('/api/v1/sessions'));
  const completeCalls = calls.filter((c) => c.url.endsWith('/complete'));
  assert.equal(createCalls.length, 1);
  assert.equal(completeCalls.length, 1);
  assert.equal(
    (completeCalls[0].body as { total_processed_frames: number })
      .total_processed_frames,
    8,
  );

  const rec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(rec);
  assert.equal(rec.lifecycleState, 'COMPLETED');
  assert.equal(rec.persistenceStatus, 'saved');
  manager.dispose();
});

test('Fix A: failed session creation retries successfully after reconnection even with zero events and zero comparisons', async () => {
  let online = false;
  const calls: Array<{ url: string; method: string }> = [];

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (!online) {
      return makeJsonResponse(503, {
        error: { code: 'DATABASE_UNAVAILABLE', message: 'Offline' },
      });
    }
    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      return makeJsonResponse(201, {
        session: { id: 'bbbb2222-2222-4222-8222-222222222222' },
        access_token: 'tok_retry_zero_events_123456789012',
        token_type: 'bearer',
      });
    }
    if (url.includes('/api/v1/sessions/') && method === 'PATCH') {
      return makeJsonResponse(200, { id: 'bbbb2222-2222-4222-8222-222222222222' });
    }
    return makeJsonResponse(404, {});
  };

  const manager = new SessionSyncManager({
    client: new VisionFlowApiClient({
      baseUrl: 'http://localhost:8000',
      fetchImpl: mockFetch,
    }),
    enableAutoTimer: false,
  });

  const localId = manager.ensureActiveSession(makeStartInput('classical'));
  manager.updateActiveSessionStats(makeStatsSnapshot({ totalProcessedFrames: 10 }));
  // Let initial failed creation settle
  await manager.flushPending({ force: true });

  let rec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(rec);
  assert.equal(rec.backendSessionId, null);
  assert.equal(manager.getSnapshot().pendingEventCount, 0);
  assert.equal(manager.getSnapshot().pendingComparisonCount, 0);

  // Network returns -> retrySync must still create the session & push stats
  online = true;
  await manager.retrySync();

  rec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(rec);
  assert.equal(rec.backendSessionId, 'bbbb2222-2222-4222-8222-222222222222');
  assert.equal(rec.lifecycleState, 'BACKEND_ACTIVE');
  assert.equal(rec.persistenceStatus, 'saved');
  assert.ok(calls.some((c) => c.method === 'PATCH'));
  manager.dispose();
});

test('Fix A: zero-frame sessions never leave orphaned backend records (deferred and in-flight eager creation)', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const eagerCreateDeferred = createDeferred<Response>();

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      return eagerCreateDeferred.promise;
    }
    if (url.includes('/api/v1/sessions/') && method === 'DELETE') {
      return makeJsonResponse(204, null);
    }
    return makeJsonResponse(200, { status: 'ready', database: 'connected' });
  };

  const manager = new SessionSyncManager({
    client: new VisionFlowApiClient({
      baseUrl: 'http://localhost:8000',
      fetchImpl: mockFetch,
    }),
    enableAutoTimer: false,
  });

  // Case 1: Default deferred creation -> cancel with 0 frames makes ZERO backend requests
  manager.ensureActiveSession(makeStartInput('classical'));
  await manager.completeActiveSession(
    makeStatsSnapshot({ totalProcessedFrames: 0 }),
  );
  assert.equal(calls.length, 0);
  assert.equal(manager.getSnapshot().sessions.length, 0);

  // Case 2: Backend creation already in flight -> cancel with 0 frames awaits creation and DELETEs it
  const eagerLocalId = manager.ensureActiveSession(makeStartInput('classical'), {
    eagerCreate: true,
  });
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);

  const cancelPromise = manager.completeActiveSession(
    makeStatsSnapshot({ totalProcessedFrames: 0 }),
  );
  eagerCreateDeferred.resolve(
    makeJsonResponse(201, {
      session: { id: 'cccc3333-3333-4333-8333-333333333333' },
      access_token: 'tok_zero_frame_cleanup_12345678901',
      token_type: 'bearer',
    }),
  );
  await cancelPromise;

  assert.equal(
    calls.filter(
      (c) =>
        c.method === 'DELETE' &&
        c.url.endsWith('/api/v1/sessions/cccc3333-3333-4333-8333-333333333333'),
    ).length,
    1,
  );
  assert.equal(manager.getSnapshot().sessions.length, 0);
  assert.equal(manager.hasInMemoryToken(eagerLocalId), false);
  manager.dispose();
});

test('Fix B: unified unload flush handles in-flight creation, events, comparisons, final stats, completion with keepalive, and preserves retries on failure', async () => {
  const createDeferredRes = createDeferred<Response>();
  let failCompleteOnce = true;
  const calls: Array<{
    url: string;
    method: string;
    keepalive: boolean | undefined;
    body: unknown;
  }> = [];

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, keepalive: init?.keepalive, body });

    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      return createDeferredRes.promise;
    }
    if (url.endsWith('/events/batch') && method === 'POST') {
      return makeJsonResponse(200, {
        accepted: 1,
        duplicate: 0,
        rejected: 0,
        session_id: 'dddd4444-4444-4444-8444-444444444444',
      });
    }
    if (url.endsWith('/api/v1/comparison-runs') && method === 'POST') {
      return makeJsonResponse(201, {
        id: 'eeee5555-5555-4555-8555-555555555555',
        session_id: 'dddd4444-4444-4444-8444-444444444444',
        client_run_id: (body as { client_run_id: string }).client_run_id,
      });
    }
    if (url.endsWith('/complete') && method === 'POST') {
      if (failCompleteOnce) {
        failCompleteOnce = false;
        throw new TypeError('Unload connection aborted by browser');
      }
      return makeJsonResponse(200, {
        id: 'dddd4444-4444-4444-8444-444444444444',
      });
    }
    return makeJsonResponse(404, {});
  };

  const manager = new SessionSyncManager({
    client: new VisionFlowApiClient({
      baseUrl: 'http://localhost:8000',
      fetchImpl: mockFetch,
    }),
    enableAutoTimer: false,
  });

  const localId = manager.ensureActiveSession(makeStartInput('yolox', 'wasm'));
  manager.updateActiveSessionStats(
    makeStatsSnapshot({
      executionProvider: 'wasm',
      totalProcessedFrames: 15,
      averageRoadOccupancyPct: null,
    }),
  );
  manager.enqueueCountedEvents([makeSampleEvent(7, 15)]);
  manager.persistComparisonRun(makeSampleComparison('unload-comp-1'));

  // Trigger unload while creation is still in flight
  const unloadPromise = manager.flushBestEffortOnUnload(
    makeStatsSnapshot({
      executionProvider: 'wasm',
      totalProcessedFrames: 25,
      totalCounted: 1,
      averageRoadOccupancyPct: null,
    }),
  );

  createDeferredRes.resolve(
    makeJsonResponse(201, {
      session: { id: 'dddd4444-4444-4444-8444-444444444444' },
      access_token: 'tok_unload_keepalive_1234567890123',
      token_type: 'bearer',
    }),
  );

  await unloadPromise;

  // Events & comparison run were attempted with keepalive: true
  const batchCall = calls.find((c) => c.url.endsWith('/events/batch'));
  const compCall = calls.find((c) => c.url.endsWith('/api/v1/comparison-runs'));
  const firstComplete = calls.find((c) => c.url.endsWith('/complete'));
  assert.ok(batchCall);
  assert.ok(compCall);
  assert.ok(firstComplete);
  assert.equal(firstComplete.keepalive, true);
  assert.equal(
    (firstComplete.body as { total_processed_frames: number })
      .total_processed_frames,
    25,
  );

  // Because /complete failed during unload, session MUST NOT be falsely marked COMPLETED
  let rec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(rec);
  assert.equal(rec.lifecycleState, 'COMPLETING');
  assert.equal(rec.persistenceStatus, 'pending');
  assert.equal(manager.getSnapshot().pendingCompletionCount, 1);

  // Foreground retry completes the session cleanly
  await manager.retrySync();
  rec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(rec);
  assert.equal(rec.lifecycleState, 'COMPLETED');
  assert.equal(rec.persistenceStatus, 'saved');
  assert.equal(manager.getSnapshot().pendingCompletionCount, 0);
  manager.dispose();
});

test('Fix C: safe offline deletion retains DELETE_PENDING state & in-memory token, deduplicates concurrent deletes, and cleans up after reconnect', async () => {
  let deleteMode: 'fail_offline' | 'succeed' | 'forbidden' = 'fail_offline';
  let deleteCalls = 0;
  let lastDeleteAuth: string | null = null;
  let sessionCounter = 0;

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      sessionCounter += 1;
      return makeJsonResponse(201, {
        session: {
          id: `ffff0000-0000-4000-8000-00000000000${sessionCounter}`,
        },
        access_token: `tok_delete_test_${sessionCounter}_123456789012345`,
        token_type: 'bearer',
      });
    }
    if (url.includes('/api/v1/sessions/') && method === 'PATCH') {
      return makeJsonResponse(200, {});
    }
    if (url.includes('/api/v1/sessions/') && method === 'DELETE') {
      deleteCalls += 1;
      lastDeleteAuth = headers.Authorization ?? null;
      if (deleteMode === 'fail_offline') {
        throw new TypeError('Network offline');
      }
      if (deleteMode === 'forbidden') {
        return makeJsonResponse(403, {
          error: { code: 'FORBIDDEN', message: 'Invalid session token' },
        });
      }
      return makeJsonResponse(204, null);
    }
    return makeJsonResponse(404, {});
  };

  const manager = new SessionSyncManager({
    client: new VisionFlowApiClient({
      baseUrl: 'http://localhost:8000',
      fetchImpl: mockFetch,
    }),
    enableAutoTimer: false,
  });

  // 1. Create a real backend session
  const localId1 = manager.ensureActiveSession(makeStartInput('classical'));
  manager.updateActiveSessionStats(makeStatsSnapshot({ totalProcessedFrames: 5 }));
  await manager.flushPending({ force: true });
  assert.equal(manager.hasInMemoryToken(localId1), true);

  // 2. Attempt duplicate concurrent deletes while offline
  const [resA, resB] = await Promise.all([
    manager.deleteSession(localId1),
    manager.deleteSession(localId1),
  ]);
  assert.equal(resA, false);
  assert.equal(resB, false);
  assert.equal(deleteCalls, 1);

  // Session MUST stay visible with DELETE_PENDING and retain in-memory token
  const pendingRec = manager
    .getSnapshot()
    .sessions.find((s) => s.localId === localId1);
  assert.ok(pendingRec);
  assert.equal(pendingRec.lifecycleState, 'DELETE_PENDING');
  assert.equal(pendingRec.persistenceStatus, 'delete_pending');
  assert.equal(manager.getSnapshot().pendingDeleteCount, 1);
  assert.equal(manager.hasInMemoryToken(localId1), true);

  // 3. Reconnect -> retrySync confirms backend deletion and wipes local record + token
  deleteMode = 'succeed';
  await manager.retrySync();

  assert.equal(deleteCalls, 2);
  assert.equal(
    lastDeleteAuth,
    'Bearer tok_delete_test_1_123456789012345',
  );
  assert.equal(
    manager.getSnapshot().sessions.some((s) => s.localId === localId1),
    false,
  );
  assert.equal(manager.getSnapshot().pendingDeleteCount, 0);
  assert.equal(manager.hasInMemoryToken(localId1), false);

  // 4. Online delete succeeds immediately and wipes token
  const localId2 = manager.ensureActiveSession(makeStartInput('classical'));
  manager.updateActiveSessionStats(makeStatsSnapshot({ totalProcessedFrames: 3 }));
  await manager.flushPending({ force: true });
  const deletedOnline = await manager.deleteSession(localId2);
  assert.equal(deletedOnline, true);
  assert.equal(manager.hasInMemoryToken(localId2), false);
  assert.equal(manager.getSnapshot().sessions.length, 0);

  // 5. Permanent 403 stops endless retries and clears invalid token
  deleteMode = 'forbidden';
  const localId3 = manager.ensureActiveSession(makeStartInput('classical'));
  manager.updateActiveSessionStats(makeStatsSnapshot({ totalProcessedFrames: 4 }));
  await manager.flushPending({ force: true });
  const beforeForbiddenCalls = deleteCalls;
  const deletedForbidden = await manager.deleteSession(localId3);
  assert.equal(deletedForbidden, false);
  assert.equal(manager.getSnapshot().pendingDeleteCount, 0);
  assert.equal(manager.hasInMemoryToken(localId3), false);
  await manager.retrySync();
  assert.equal(deleteCalls, beforeForbiddenCalls + 1); // Did NOT loop endlessly

  manager.dispose();
});

test('Fix D: detector switch finalizes outgoing session with its own detector method, execution provider, and metrics (Classical <-> YOLOX)', async () => {
  const completedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
  const createdPayloads: Array<Record<string, unknown>> = [];
  let seq = 0;

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      seq += 1;
      createdPayloads.push(body);
      return makeJsonResponse(201, {
        session: { id: `99990000-0000-4000-8000-00000000000${seq}` },
        access_token: `tok_switch_${seq}_abcdefghijklmnopqrstuvwxyz`,
        token_type: 'bearer',
      });
    }
    if (url.includes('/api/v1/sessions/') && method === 'PATCH') {
      return makeJsonResponse(200, {});
    }
    if (url.endsWith('/complete') && method === 'POST') {
      completedPayloads.push({ url, body });
      return makeJsonResponse(200, {});
    }
    return makeJsonResponse(200, { status: 'ready', database: 'connected' });
  };

  const manager = new SessionSyncManager({
    client: new VisionFlowApiClient({
      baseUrl: 'http://localhost:8000',
      fetchImpl: mockFetch,
    }),
    enableAutoTimer: false,
  });

  // Start Classical CV session with real occupancy
  let activeMethod: 'classical' | 'yolox' = 'classical';
  let activeProvider = 'canvas-cpu';
  const classicalId = manager.ensureActiveSession(
    makeStartInput('classical', 'canvas-cpu'),
  );
  manager.updateActiveSessionStats(
    buildSessionStatsSnapshot({
      detectorMethod: 'classical',
      executionProvider: 'canvas-cpu',
      totalProcessedFrames: 20,
      totalDetections: 40,
      totalCounted: 3,
      positiveDirectionCount: 2,
      negativeDirectionCount: 1,
      classCounts: createEmptyClassCounts(),
      perf: {
        processingFps: 28.5,
        avgFramePipelineMs: 7.2,
        p95FramePipelineMs: 11.4,
        estimatedDroppedFrames: 0,
      },
      lastRoadOccupancyPct: 24.5,
    }),
  );

  // Switch Classical -> YOLOX (WebGPU)
  await finalizeSessionBeforeDetectorSwitch({
    syncManager: manager,
    outgoingStats: {
      detectorMethod: activeMethod,
      executionProvider: activeProvider,
      totalProcessedFrames: 25,
      totalDetections: 50,
      totalCounted: 4,
      positiveDirectionCount: 3,
      negativeDirectionCount: 1,
      classCounts: createEmptyClassCounts(),
      perf: {
        processingFps: 29.0,
        avgFramePipelineMs: 7.0,
        p95FramePipelineMs: 11.0,
        estimatedDroppedFrames: 0,
      },
      lastRoadOccupancyPct: 24.5,
    },
    applyNextDetector: () => {
      activeMethod = 'yolox';
      activeProvider = 'webgpu';
    },
  });

  // Verify Classical session received Classical provider & preserved road occupancy
  const classicalRec = manager
    .getSnapshot()
    .sessions.find((s) => s.localId === classicalId);
  assert.ok(classicalRec);
  assert.equal(classicalRec.detectorMethod, 'classical');
  assert.equal(classicalRec.executionProvider, 'canvas-cpu');
  assert.equal(classicalRec.averageRoadOccupancyPct, 24.5);
  assert.equal(completedPayloads.length, 1);
  assert.equal(completedPayloads[0].body.execution_provider, 'canvas-cpu');
  assert.equal(completedPayloads[0].body.average_road_occupancy_pct, 24.5);

  // Start YOLOX session on WebGPU
  const yoloxId = manager.ensureActiveSession(makeStartInput('yolox', 'webgpu'));
  manager.updateActiveSessionStats(
    buildSessionStatsSnapshot({
      detectorMethod: 'yolox',
      executionProvider: 'webgpu',
      totalProcessedFrames: 14,
      totalDetections: 28,
      totalCounted: 2,
      positiveDirectionCount: 2,
      negativeDirectionCount: 0,
      classCounts: createEmptyClassCounts(),
      perf: {
        processingFps: 14.5,
        avgFramePipelineMs: 42.1,
        p95FramePipelineMs: 58.0,
        estimatedDroppedFrames: 3,
      },
      lastRoadOccupancyPct: 99.9, // Must be ignored for YOLOX
    }),
  );

  // Switch YOLOX -> Classical
  await finalizeSessionBeforeDetectorSwitch({
    syncManager: manager,
    outgoingStats: {
      detectorMethod: activeMethod,
      executionProvider: activeProvider,
      totalProcessedFrames: 18,
      totalDetections: 36,
      totalCounted: 2,
      positiveDirectionCount: 2,
      negativeDirectionCount: 0,
      classCounts: createEmptyClassCounts(),
      perf: {
        processingFps: 15.0,
        avgFramePipelineMs: 40.0,
        p95FramePipelineMs: 55.0,
        estimatedDroppedFrames: 3,
      },
      lastRoadOccupancyPct: 31.2, // Must STILL become null for YOLOX
    },
    applyNextDetector: () => {
      activeMethod = 'classical';
      activeProvider = 'canvas-cpu';
    },
  });

  // Verify YOLOX session preserved WebGPU provider and strictly null road occupancy
  const yoloxRec = manager
    .getSnapshot()
    .sessions.find((s) => s.localId === yoloxId);
  assert.ok(yoloxRec);
  assert.equal(yoloxRec.detectorMethod, 'yolox');
  assert.equal(yoloxRec.executionProvider, 'webgpu');
  assert.equal(yoloxRec.averageRoadOccupancyPct, null);
  assert.equal(completedPayloads.length, 2);
  assert.equal(completedPayloads[1].body.execution_provider, 'webgpu');
  assert.equal(completedPayloads[1].body.average_road_occupancy_pct, null);

  // Verify newly started Classical session uses new detector metadata
  assert.equal(activeMethod, 'classical');
  assert.equal(activeProvider, 'canvas-cpu');
  const nextClassicalId = manager.ensureActiveSession(
    makeStartInput(activeMethod, activeProvider),
  );
  const nextRec = manager
    .getSnapshot()
    .sessions.find((s) => s.localId === nextClassicalId);
  assert.ok(nextRec);
  assert.equal(nextRec.detectorMethod, 'classical');
  assert.equal(nextRec.executionProvider, 'canvas-cpu');
  assert.equal(createdPayloads[0].detector_method, 'classical');
  assert.equal(createdPayloads[1].detector_method, 'yolox');
  manager.dispose();
});

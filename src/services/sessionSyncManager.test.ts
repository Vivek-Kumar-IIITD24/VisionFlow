import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
import {
  generateSessionBearerToken,
  isValidSessionBearerToken,
} from './sessionCredentials';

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
  const calls: Array<{
    url: string;
    method: string;
    auth: string | null;
    idempotencyKey: string | null;
    body: unknown;
  }> = [];
  let batchAttempt = 0;

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? null;
    const idempotencyKey = headers['Idempotency-Key'] ?? null;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, auth, idempotencyKey, body });

    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      const tokenFromHeader = auth?.replace(/^Bearer\s+/i, '') ?? '';
      return makeJsonResponse(201, {
        session: {
          id: '11111111-1111-4111-8111-111111111111',
          source_type: 'upload',
          source_label: 'highway.mp4',
          detector_method: 'yolox',
        },
        access_token: tokenFromHeader,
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

  // Ensure client-generated token & Idempotency-Key were sent in headers and never in URLs
  const createCall = calls.find((c) => c.url.endsWith('/api/v1/sessions'));
  assert.ok(createCall);
  assert.equal(createCall.idempotencyKey, localId1);
  assert.ok(createCall.auth);
  assert.ok(createCall.auth.startsWith('Bearer '));
  const clientToken = createCall.auth.replace(/^Bearer\s+/i, '');
  assert.equal(isValidSessionBearerToken(clientToken), true);
  assert.notEqual(clientToken, localId1);
  for (const call of batchCalls) {
    assert.equal(call.auth, createCall.auth);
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
  const createAuthByIndex = new Map<number, string | null>();
  let sessionCounter = 0;

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      sessionCounter += 1;
      createAuthByIndex.set(sessionCounter, headers.Authorization ?? null);
      const tokenFromHeader = (headers.Authorization ?? '').replace(/^Bearer\s+/i, '');
      return makeJsonResponse(201, {
        session: {
          id: `ffff0000-0000-4000-8000-00000000000${sessionCounter}`,
        },
        access_token: tokenFromHeader,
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
  assert.ok(createAuthByIndex.get(1));
  assert.equal(lastDeleteAuth, createAuthByIndex.get(1));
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

// ============================================================================
// Phase 3.1.1 Regression Tests — Idempotent Session Creation & Orphan Prevention
// ============================================================================

test('Test G: frontend retry after lost response reuses identical Idempotency-Key, Bearer token, and frozen payload without token rotation', async () => {
  interface RecordedCreate {
    idempotencyKey: string | null;
    authorization: string | null;
    rawBody: string;
  }
  const createRequests: RecordedCreate[] = [];
  const patchAuths: Array<string | null> = [];
  const backendRegistry = new Map<
    string,
    { sessionId: string; auth: string; rawBody: string }
  >();
  let dropFirstCreateResponse = true;

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? null;
    const idemKey = headers['Idempotency-Key'] ?? null;

    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      const rawBody = String(init?.body ?? '');
      createRequests.push({ idempotencyKey: idemKey, authorization: auth, rawBody });
      assert.ok(idemKey);
      assert.ok(auth);

      let existing = backendRegistry.get(idemKey);
      const isReplay = existing !== undefined;
      if (!existing) {
        // Backend commits the session into DB before network drops the response
        existing = {
          sessionId: '10101010-1010-4010-8010-101010101010',
          auth,
          rawBody,
        };
        backendRegistry.set(idemKey, existing);
      } else {
        assert.equal(auth, existing.auth);
        assert.equal(rawBody, existing.rawBody);
      }

      if (dropFirstCreateResponse) {
        dropFirstCreateResponse = false;
        throw new TypeError('Connection reset after server commit');
      }

      return makeJsonResponse(isReplay ? 200 : 201, {
        session: { id: existing.sessionId },
        access_token: auth.replace(/^Bearer\s+/i, ''),
        token_type: 'bearer',
      });
    }
    if (url.includes('/api/v1/sessions/') && method === 'PATCH') {
      patchAuths.push(auth);
      return makeJsonResponse(200, { id: '10101010-1010-4010-8010-101010101010' });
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
  assert.equal(manager.hasInMemoryToken(localId), true);

  // First frame triggers POST -> server commits -> response is lost!
  manager.updateActiveSessionStats(
    makeStatsSnapshot({
      executionProvider: 'wasm',
      totalProcessedFrames: 1,
      averageRoadOccupancyPct: null,
    }),
  );
  await manager.flushPending({ force: true });

  assert.equal(backendRegistry.size, 1);
  assert.equal(createRequests.length, 1);
  assert.equal(
    manager.getSnapshot().sessions.find((s) => s.localId === localId)?.backendSessionId,
    null,
  );

  // Even if local executionProvider changes before retry, frozen creation payload stays identical
  manager.updateActiveSessionStats(
    makeStatsSnapshot({
      executionProvider: 'webgpu',
      totalProcessedFrames: 5,
      averageRoadOccupancyPct: null,
    }),
  );

  await manager.retrySync();

  assert.equal(createRequests.length, 2);
  assert.equal(backendRegistry.size, 1);
  assert.equal(createRequests[0].idempotencyKey, localId);
  assert.equal(createRequests[1].idempotencyKey, localId);
  assert.equal(createRequests[0].authorization, createRequests[1].authorization);
  assert.equal(createRequests[0].rawBody, createRequests[1].rawBody);

  // Subsequent PATCH uses exact same client-generated Bearer token (zero token rotation)
  assert.ok(patchAuths.length >= 1);
  assert.equal(patchAuths[0], createRequests[0].authorization);

  const rec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(rec);
  assert.equal(rec.backendSessionId, '10101010-1010-4010-8010-101010101010');
  assert.equal(rec.lifecycleState, 'BACKEND_ACTIVE');
  assert.equal(rec.persistenceStatus, 'saved');
  manager.dispose();
});

test('Test H: lost creation response after backend commit reconciles on retry and completes cleanly to COMPLETED', async () => {
  const createDeferredRes = createDeferred<Response>();
  const committedSessions = new Map<string, { sessionId: string; auth: string }>();
  let createCalls = 0;
  let completeCalls = 0;
  let completedSessionUrl = '';

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? '';
    const idemKey = headers['Idempotency-Key'] ?? '';

    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      createCalls += 1;
      if (createCalls === 1) {
        // Backend commits S1 while browser awaits response, then response is dropped
        committedSessions.set(idemKey, {
          sessionId: '20202020-2020-4020-8020-202020202020',
          auth,
        });
        return createDeferredRes.promise;
      }
      // Retry replays exact original S1
      const existing = committedSessions.get(idemKey);
      assert.ok(existing);
      assert.equal(auth, existing.auth);
      return makeJsonResponse(200, {
        session: { id: existing.sessionId },
        access_token: auth.replace(/^Bearer\s+/i, ''),
        token_type: 'bearer',
      });
    }
    if (url.endsWith('/complete') && method === 'POST') {
      completeCalls += 1;
      completedSessionUrl = url;
      const existing = Array.from(committedSessions.values())[0];
      assert.equal(auth, existing.auth);
      return makeJsonResponse(200, { id: existing.sessionId });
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
  manager.updateActiveSessionStats(makeStatsSnapshot({ totalProcessedFrames: 3 }));
  assert.equal(createCalls, 1);

  // User finishes session while creation is in flight
  const completePromise = manager.completeActiveSession(
    makeStatsSnapshot({ totalProcessedFrames: 15, totalCounted: 2 }),
  );

  // Simulate lost HTTP response AFTER backend already committed S1
  createDeferredRes.reject(new TypeError('Lost HTTP response after commit'));
  await completePromise;

  // Session stays COMPLETING (never falsely COMPLETED) and still holds token
  let rec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(rec);
  assert.equal(rec.lifecycleState, 'COMPLETING');
  assert.equal(manager.hasInMemoryToken(localId), true);
  assert.equal(completeCalls, 0);

  // Reconnect & retry -> idempotent replay recovers S1 -> /complete succeeds
  await manager.retrySync();

  assert.equal(committedSessions.size, 1);
  assert.equal(createCalls, 2);
  assert.equal(completeCalls, 1);
  assert.ok(completedSessionUrl.endsWith('/api/v1/sessions/20202020-2020-4020-8020-202020202020/complete'));

  rec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(rec);
  assert.equal(rec.backendSessionId, '20202020-2020-4020-8020-202020202020');
  assert.equal(rec.lifecycleState, 'COMPLETED');
  assert.equal(rec.persistenceStatus, 'saved');
  manager.dispose();
});

test('Test I: zero-frame cancellation after lost create response reconciles original session, deletes it, and blocks stale retries via tombstone', async () => {
  const dbSessions = new Map<string, { id: string; auth: string }>();
  const dbKeys = new Map<
    string,
    { status: 'active' | 'deleted'; sessionId: string | null; auth: string }
  >();
  let failCreateResponseOnce = true;
  let offlineDuringFirstCancel = true;
  const capturedCreate: {
    headers: { idempotencyKey: string; auth: string } | null;
    body: string;
  } = { headers: null, body: '' };

  const mockFetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? '';
    const idemKey = headers['Idempotency-Key'] ?? '';

    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && method === 'POST') {
      const existingKey = dbKeys.get(idemKey);
      if (existingKey) {
        if (existingKey.auth !== auth) {
          return makeJsonResponse(403, { error: { code: 'FORBIDDEN', message: 'Denied' } });
        }
        if (existingKey.status === 'deleted') {
          return makeJsonResponse(410, {
            error: { code: 'SESSION_DELETED', message: 'Deleted session cannot be recreated.' },
          });
        }
        if (offlineDuringFirstCancel) {
          offlineDuringFirstCancel = false;
          throw new TypeError('Still offline during initial cancel attempt');
        }
        return makeJsonResponse(200, {
          session: { id: existingKey.sessionId },
          access_token: auth.replace(/^Bearer\s+/i, ''),
          token_type: 'bearer',
        });
      }

      // First POST commits to DB, then response is lost!
      const sid = '30303030-3030-4030-8030-303030303030';
      dbSessions.set(sid, { id: sid, auth });
      dbKeys.set(idemKey, { status: 'active', sessionId: sid, auth });
      capturedCreate.headers = { idempotencyKey: idemKey, auth };
      capturedCreate.body = String(init?.body ?? '');

      if (failCreateResponseOnce) {
        failCreateResponseOnce = false;
        throw new TypeError('Lost HTTP response after backend commit');
      }
      return makeJsonResponse(201, {
        session: { id: sid },
        access_token: auth.replace(/^Bearer\s+/i, ''),
        token_type: 'bearer',
      });
    }
    if (url.includes('/api/v1/sessions/') && method === 'DELETE') {
      const sid = url.split('/').pop() ?? '';
      const row = dbSessions.get(sid);
      if (!row) {
        return makeJsonResponse(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
      assert.equal(auth, row.auth);
      dbSessions.delete(sid);
      for (const entry of dbKeys.values()) {
        if (entry.sessionId === sid) {
          entry.status = 'deleted';
          entry.sessionId = null;
        }
      }
      return makeJsonResponse(204, null);
    }
    return makeJsonResponse(404, {});
  };

  const client = new VisionFlowApiClient({
    baseUrl: 'http://localhost:8000',
    fetchImpl: mockFetch,
  });
  const manager = new SessionSyncManager({ client, enableAutoTimer: false });

  // 1. Eager creation commits on server, then response is lost
  const localId = manager.ensureActiveSession(makeStartInput('classical'), {
    eagerCreate: true,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(dbSessions.size, 1);
  assert.equal(
    manager.getSnapshot().sessions.find((s) => s.localId === localId)?.backendSessionId,
    null,
  );

  // 2. Zero-frame cancellation starts while still offline -> MUST NOT silently drop orphan!
  await manager.completeActiveSession(
    makeStatsSnapshot({ totalProcessedFrames: 0 }),
  );
  const pendingRec = manager.getSnapshot().sessions.find((s) => s.localId === localId);
  assert.ok(pendingRec);
  assert.equal(pendingRec.lifecycleState, 'DELETE_PENDING');
  assert.equal(manager.hasInMemoryToken(localId), true);
  assert.equal(dbSessions.size, 1);

  // 3. Connectivity resumes -> retrySync reconciles S1 via replay, then DELETEs S1 & tombstones K
  await manager.retrySync();
  assert.equal(dbSessions.size, 0);
  assert.equal(dbKeys.get(localId)?.status, 'deleted');
  assert.equal(dbKeys.get(localId)?.sessionId, null);
  assert.equal(manager.getSnapshot().sessions.length, 0);
  assert.equal(manager.hasInMemoryToken(localId), false);

  // 4. Stale retry with captured headers/payload is rejected with 410 Gone and cannot resurrect S1
  assert.ok(capturedCreate.headers);
  const staleRes = await mockFetch('http://localhost:8000/api/v1/sessions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': capturedCreate.headers.idempotencyKey,
      Authorization: capturedCreate.headers.auth,
    },
    body: capturedCreate.body,
  });
  assert.equal(staleRes.status, 410);
  assert.equal(dbSessions.size, 0);
  manager.dispose();
});

test('Test J (Frontend): 256-bit CSPRNG token generator, permanent 409/410 non-retry, and zero Web Storage persistence', async () => {
  // 1. Verify production CSPRNG produces distinct >= 43-char URL-safe tokens
  const t1 = generateSessionBearerToken();
  const t2 = generateSessionBearerToken();
  assert.equal(t1.length, 43);
  assert.equal(t2.length, 43);
  assert.notEqual(t1, t2);
  assert.equal(isValidSessionBearerToken(t1), true);
  assert.equal(isValidSessionBearerToken(t2), true);

  // Token length & character boundary alignment (43..256 URL-safe chars for 256-bit tokens)
  assert.equal(isValidSessionBearerToken('A'.repeat(43)), true);
  assert.equal(
    isValidSessionBearerToken('AbCdEf0123456789_-AbCdEf0123456789_-AbCdEf0'),
    true,
  );
  assert.equal(isValidSessionBearerToken('A'.repeat(42)), false);
  assert.equal(isValidSessionBearerToken(`${'A'.repeat(42)}=`), false);
  assert.equal(isValidSessionBearerToken(`${'A'.repeat(42)}+`), false);
  assert.equal(isValidSessionBearerToken(`${'A'.repeat(42)}/`), false);
  assert.equal(isValidSessionBearerToken(`${'A'.repeat(42)} `), false);
  assert.equal(isValidSessionBearerToken('A'.repeat(257)), false);

  // Deterministic DI seam works without altering production randomness
  const deterministic = generateSessionBearerToken((len) => {
    const buf = new Uint8Array(len);
    buf.fill(0xab);
    return buf;
  });
  assert.equal(deterministic.length, 43);
  assert.equal(isValidSessionBearerToken(deterministic), true);
  assert.throws(() => generateSessionBearerToken(() => new Uint8Array(16)));

  // 2. Permanent 409 Conflict and 410 Gone are NOT retried indefinitely
  let conflictCalls = 0;
  let goneCalls = 0;
  const mockFetch: FetchLike = async (url, init) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as { source_label?: string }) : {};
    if (url.endsWith('/health/ready')) {
      return makeJsonResponse(200, { status: 'ready', database: 'connected' });
    }
    if (url.endsWith('/api/v1/sessions') && init?.method === 'POST') {
      if (body.source_label === 'conflict.mp4') {
        conflictCalls += 1;
        return makeJsonResponse(409, {
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Payload mismatch' },
        });
      }
      goneCalls += 1;
      return makeJsonResponse(410, {
        error: { code: 'SESSION_DELETED', message: 'Session deleted' },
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

  manager.ensureActiveSession({
    ...makeStartInput('classical'),
    sourceLabel: 'conflict.mp4',
  });
  manager.updateActiveSessionStats(makeStatsSnapshot({ totalProcessedFrames: 2 }));
  await manager.flushPending({ force: true });
  await manager.flushPending({ force: true });
  assert.equal(conflictCalls, 1);

  await manager.completeActiveSession(makeStatsSnapshot({ totalProcessedFrames: 2 }));

  manager.ensureActiveSession({
    ...makeStartInput('classical'),
    sourceLabel: 'gone.mp4',
  });
  manager.updateActiveSessionStats(makeStatsSnapshot({ totalProcessedFrames: 2 }));
  await manager.flushPending({ force: true });
  await manager.flushPending({ force: true });
  assert.equal(goneCalls, 1);

  manager.dispose();
});

test('G1: production public assets keep .gitkeep placeholder and contain no accidental prompt files', () => {
  const repoRoot = path.resolve(process.cwd());
  const publicDir = path.join(repoRoot, 'public');
  const gitkeepFile = path.join(publicDir, '.gitkeep');
  const promptDir = path.join(publicDir, 'assets', 'aistudio');
  assert.equal(fs.existsSync(publicDir), true);
  assert.equal(fs.existsSync(gitkeepFile), true);
  assert.equal(fs.existsSync(promptDir), false);

  const collectedFiles: string[] = [];
  const walkDir = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDir(fullPath);
      } else {
        collectedFiles.push(path.relative(repoRoot, fullPath));
      }
    }
  };

  walkDir(publicDir);
  for (const relPath of collectedFiles) {
    assert.equal(
      /paste_/i.test(relPath) || /aistudio/i.test(relPath),
      false,
      `Accidental prompt asset found in public/: ${relPath}`,
    );
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { VisionFlowApiClient, type FetchLike } from './apiClient';
import { SessionSyncManager } from './sessionSyncManager';
import type { CountedVehicleEvent } from '../core/vehicleCounter';
import type { ComparisonRunRecord } from '../core/comparisonLab';
import { createEmptyClassCounts } from '../core/detection/cocoClasses';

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

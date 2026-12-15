import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY_SETTINGS, NIGHT_SETTINGS, type SceneSettings } from './config';
import { analyzeScene, computeMeanBrightness } from './sceneAnalyzer';
import {
  FORBIDDEN_ASSIGNMENT_COST,
  solveHungarianAssignment,
} from './hungarian';
import {
  MultiObjectTracker,
  VehicleCounter,
  computeIoU,
  signedDistanceFromLine,
  type CountingLineConfig,
} from './tracker';
import { AdaptiveGaussianBackgroundSubtractor } from './detector';
import {
  MotionAndOccupancyAnalyzer,
  classifyOccupancyLevel,
  computeRoadOccupancyPct,
} from './densityEstimator';
import {
  MAX_VIDEO_FILE_BYTES,
  classifyVideoMediaError,
  createInitialVideoInputState,
  extractVideoMetadata,
  formatDuration,
  formatFileSize,
  transitionVideoState,
  validateVideoFile,
} from './videoValidator';
import { PipelinePerfMonitor } from './perfMonitor';
import { classifyCameraError, stopMediaStream } from './webcamState';
import {
  YOLOX_TINY_MANIFEST,
  expectedYoloxAnchorCount,
  validateModelManifest,
  validateYoloxTensorShapes,
  verifyModelChecksum,
} from './detection/modelManifest';
import {
  DEFAULT_YOLOX_CONFIG,
  validateYoloxConfig,
} from './detection/VehicleDetector';
import {
  DEFAULT_ALLOWED_VEHICLE_CLASS_IDS,
  VEHICLE_COCO_ID_MAP,
  isAllowedVehicleClass,
} from './detection/cocoClasses';
import { preprocessRgbaBuffer } from './detection/preprocessing';
import { applyClassAwareNms, computeBoxIoUXyxy } from './detection/nms';
import { decodeYoloxOutput, getYoloxGridTable } from './detection/postprocessing';
import { YOLOXVehicleDetector } from './detection/YOLOXVehicleDetector';
import type { YoloxSessionAdapter } from './detection/modelManager';
import { ClassicalVehicleDetector } from './detection/ClassicalVehicleDetector';
import {
  COMPARISON_DISCLAIMER,
  buildComparisonCsv,
  generateOperationalFindings,
  type ComparisonRunRecord,
} from './comparisonLab';

function makeSolidRgba(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  return buf;
}

function drawRectRgba(
  buf: Uint8ClampedArray,
  width: number,
  height: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let y = Math.max(0, ry); y < Math.min(height, ry + rh); y++) {
    for (let x = Math.max(0, rx); x < Math.min(width, rx + rw); x++) {
      const idx = (y * width + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = 255;
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Scene Analyzer
// ---------------------------------------------------------------------------

test('sceneAnalyzer classifies brightness > 60 as DAY and <= 60 as NIGHT', () => {
  const darkFrame = makeSolidRgba(16, 16, 25, 30, 35);
  const brightFrame = makeSolidRgba(16, 16, 140, 145, 150);

  assert.ok(computeMeanBrightness(darkFrame) < 60);
  assert.ok(computeMeanBrightness(brightFrame) > 60);

  const nightResult = analyzeScene(darkFrame);
  assert.equal(nightResult.detectedMode, 'NIGHT');
  assert.equal(nightResult.effectiveMode, 'NIGHT');
  assert.equal(nightResult.settings.varThreshold, NIGHT_SETTINGS.varThreshold);

  const dayResult = analyzeScene(brightFrame);
  assert.equal(dayResult.detectedMode, 'DAY');
  assert.equal(dayResult.effectiveMode, 'DAY');
  assert.equal(dayResult.settings.varThreshold, DAY_SETTINGS.varThreshold);

  const forcedDay = analyzeScene(darkFrame, 'DAY');
  assert.equal(forcedDay.detectedMode, 'NIGHT');
  assert.equal(forcedDay.effectiveMode, 'DAY');
  assert.equal(forcedDay.settings.mode, 'DAY');
});

// ---------------------------------------------------------------------------
// 2. VehicleCounter — Genuine Directional Line Crossing
// ---------------------------------------------------------------------------

test('VehicleCounter detects both downward and upward crossings across a horizontal line', () => {
  const counter = new VehicleCounter();
  const roiY1 = 180;
  const line: CountingLineConfig = { orientation: 'horizontal', position: 432 };
  const fixedDate = new Date('2026-01-15T12:34:56.000Z');

  assert.ok(signedDistanceFromLine(300, 400, line) < 0);
  assert.ok(signedDistanceFromLine(300, 460, line) > 0);

  // Frame 1: Track 10 starts above line (cy = 180 + 200 + 30 = 410),
  //          Track 20 starts below line (cy = 180 + 240 + 30 = 450)
  const r1 = counter.evaluate(
    [
      { id: 10, x: 200, y: 200, w: 50, h: 60, life: 3, hits: 3, confirmed: true },
      { id: 20, x: 400, y: 240, w: 50, h: 60, life: 3, hits: 3, confirmed: true },
    ],
    roiY1,
    line,
    1,
    'DAY',
    undefined,
    3,
    fixedDate,
  );
  assert.equal(r1.vehicleCount, 0);
  assert.equal(r1.lineCrossed, false);

  // Frame 2: Track 10 crosses downward (cy = 445), Track 20 crosses upward (cy = 415)
  const r2 = counter.evaluate(
    [
      { id: 10, x: 200, y: 235, w: 50, h: 60, life: 4, hits: 4, confirmed: true },
      { id: 20, x: 400, y: 205, w: 50, h: 60, life: 4, hits: 4, confirmed: true },
    ],
    roiY1,
    line,
    2,
    'DAY',
    undefined,
    3,
    fixedDate,
  );
  assert.equal(r2.vehicleCount, 2);
  assert.equal(r2.positiveDirectionCount, 1);
  assert.equal(r2.negativeDirectionCount, 1);
  assert.equal(r2.lineCrossed, true);
  assert.equal(r2.newlyCounted.length, 2);

  const downEvent = r2.newlyCounted.find((e) => e.id === 10);
  const upEvent = r2.newlyCounted.find((e) => e.id === 20);
  assert.ok(downEvent);
  assert.ok(upEvent);
  assert.equal(downEvent.direction, 'down');
  assert.equal(downEvent.polarity, 'negative_to_positive');
  assert.equal(downEvent.orientation, 'horizontal');
  assert.equal(downEvent.prevCentroidY, 410);
  assert.equal(downEvent.centroidY, 445);
  assert.equal(downEvent.timestampIso, fixedDate.toISOString());

  assert.equal(upEvent.direction, 'up');
  assert.equal(upEvent.polarity, 'positive_to_negative');
  assert.equal(upEvent.prevCentroidY, 450);
  assert.equal(upEvent.centroidY, 415);
});

test('VehicleCounter detects rightward and leftward crossings across a vertical line', () => {
  const counter = new VehicleCounter();
  const roiY1 = 180;
  const line: CountingLineConfig = { orientation: 'vertical', position: 640 };

  // Frame 1: Track 1 left of x=640 (cx=615), Track 2 right of x=640 (cx=665)
  counter.evaluate(
    [
      { id: 1, x: 590, y: 120, w: 50, h: 40, life: 4, hits: 4, confirmed: true },
      { id: 2, x: 640, y: 200, w: 50, h: 40, life: 4, hits: 4, confirmed: true },
    ],
    roiY1,
    line,
    1,
    'NIGHT',
  );
  assert.equal(counter.vehicleCount, 0);

  // Frame 2: Track 1 moves right (cx=665), Track 2 moves left (cx=615)
  const res = counter.evaluate(
    [
      { id: 1, x: 640, y: 120, w: 50, h: 40, life: 5, hits: 5, confirmed: true },
      { id: 2, x: 590, y: 200, w: 50, h: 40, life: 5, hits: 5, confirmed: true },
    ],
    roiY1,
    line,
    2,
    'NIGHT',
  );
  assert.equal(res.vehicleCount, 2);
  assert.equal(res.positiveDirectionCount, 1);
  assert.equal(res.negativeDirectionCount, 1);
  assert.equal(
    res.newlyCounted.find((e) => e.id === 1)?.direction,
    'right',
  );
  assert.equal(
    res.newlyCounted.find((e) => e.id === 2)?.direction,
    'left',
  );
});

test('VehicleCounter ignores objects first appearing beyond the line and prevents duplicates', () => {
  const counter = new VehicleCounter();
  const roiY1 = 180;
  const line: CountingLineConfig = { orientation: 'horizontal', position: 400 };

  // Track 99 spawns ALREADY below the line (cy = 180 + 250 + 30 = 460) and stays below
  for (let f = 1; f <= 6; f++) {
    const r = counter.evaluate(
      [{ id: 99, x: 300, y: 250 + f * 4, w: 50, h: 60, life: f + 3, hits: f + 3, confirmed: true }],
      roiY1,
      line,
      f,
      'DAY',
    );
    assert.equal(r.vehicleCount, 0);
  }

  // Track 50 starts above line (cy = 380), crosses below (cy = 420), then oscillates back above and below
  counter.evaluate(
    [{ id: 50, x: 200, y: 170, w: 50, h: 60, life: 3, hits: 3, confirmed: true }],
    roiY1,
    line,
    10,
    'DAY',
  );
  const cross1 = counter.evaluate(
    [{ id: 50, x: 200, y: 210, w: 50, h: 60, life: 4, hits: 4, confirmed: true }],
    roiY1,
    line,
    11,
    'DAY',
  );
  assert.equal(cross1.vehicleCount, 1);

  // Oscillate back above line then down again -> must NOT double-count
  const oscUp = counter.evaluate(
    [{ id: 50, x: 200, y: 170, w: 50, h: 60, life: 5, hits: 5, confirmed: true }],
    roiY1,
    line,
    12,
    'DAY',
  );
  const oscDown = counter.evaluate(
    [{ id: 50, x: 200, y: 215, w: 50, h: 60, life: 6, hits: 6, confirmed: true }],
    roiY1,
    line,
    13,
    'DAY',
  );
  assert.equal(oscUp.vehicleCount, 1);
  assert.equal(oscDown.vehicleCount, 1);
  assert.equal(oscDown.newlyCounted.length, 0);
});

test('VehicleCounter prunes expired track memory and confirms pending tentative crossings', () => {
  const counter = new VehicleCounter();
  const roiY1 = 100;
  const line: CountingLineConfig = { orientation: 'horizontal', position: 300 };

  // Tentative track crosses on hit 2 -> held pending until confirmed on hit 3
  counter.evaluate(
    [{ id: 7, x: 100, y: 160, w: 40, h: 40, life: 1, hits: 1, confirmed: false }],
    roiY1,
    line,
    1,
    'DAY',
    new Set([7]),
  );
  const pending = counter.evaluate(
    [{ id: 7, x: 100, y: 195, w: 40, h: 40, life: 2, hits: 2, confirmed: false }],
    roiY1,
    line,
    2,
    'DAY',
    new Set([7]),
  );
  assert.equal(pending.vehicleCount, 0);

  const confirmed = counter.evaluate(
    [{ id: 7, x: 100, y: 210, w: 40, h: 40, life: 3, hits: 3, confirmed: true }],
    roiY1,
    line,
    3,
    'DAY',
    new Set([7]),
  );
  assert.equal(confirmed.vehicleCount, 1);
  assert.equal(counter.getTrackedMemorySize(), 1);
  assert.equal(counter.countedIds.size, 1);
  assert.equal(counter.countedDirections.size, 1);

  // Track 7 disappears from active registry -> all per-track collections cleaned, cumulative count preserved
  counter.evaluate([], roiY1, line, 4, 'DAY', new Set());
  assert.equal(counter.getTrackedMemorySize(), 0);
  assert.equal(counter.countedIds.size, 0);
  assert.equal(counter.countedDirections.size, 0);
  assert.equal(counter.vehicleCount, 1);
});

test('VehicleCounter pruneExpiredTracks removes expired IDs from all per-track collections while preserving active tracks and cumulative totals', () => {
  const counter = new VehicleCounter();
  const roiY1 = 100;
  const line: CountingLineConfig = { orientation: 'horizontal', position: 300 };

  // Track 1 starts above (cy=270), Track 2 starts below (cy=330)
  counter.evaluate(
    [
      { id: 1, x: 100, y: 150, w: 40, h: 40, life: 3, hits: 3, confirmed: true },
      { id: 2, x: 220, y: 210, w: 40, h: 40, life: 3, hits: 3, confirmed: true },
    ],
    roiY1,
    line,
    1,
    'DAY',
    new Set([1, 2]),
  );

  // Frame 2: Track 1 crosses down (cy=320), Track 2 crosses up (cy=280)
  const cross = counter.evaluate(
    [
      { id: 1, x: 100, y: 200, w: 40, h: 40, life: 4, hits: 4, confirmed: true },
      { id: 2, x: 220, y: 160, w: 40, h: 40, life: 4, hits: 4, confirmed: true },
    ],
    roiY1,
    line,
    2,
    'DAY',
    new Set([1, 2]),
  );
  assert.equal(cross.vehicleCount, 2);
  assert.equal(cross.positiveDirectionCount, 1);
  assert.equal(cross.negativeDirectionCount, 1);
  assert.equal(counter.getTrackedMemorySize(), 2);
  assert.equal(counter.countedIds.size, 2);
  assert.equal(counter.countedDirections.size, 2);

  // Frame 3: Track 1 expires from tracker registry; Track 2 remains active
  const afterPartialPrune = counter.evaluate(
    [{ id: 2, x: 220, y: 140, w: 40, h: 40, life: 5, hits: 5, confirmed: true }],
    roiY1,
    line,
    3,
    'DAY',
    new Set([2]),
  );

  // Track 1 removed from ALL per-track collections
  assert.equal(counter.getTrackedMemorySize(), 1);
  assert.equal(counter.countedIds.has(1), false);
  assert.equal(counter.countedDirections.has(1), false);

  // Active Track 2 remains intact and is not double-counted
  assert.equal(counter.countedIds.has(2), true);
  assert.equal(counter.countedDirections.get(2), 'up');
  assert.equal(afterPartialPrune.boxes[0].counted, true);
  assert.equal(afterPartialPrune.boxes[0].crossingDirection, 'up');
  assert.equal(afterPartialPrune.newlyCounted.length, 0);

  // Cumulative counts remain strictly preserved
  assert.equal(counter.vehicleCount, 2);
  assert.equal(counter.positiveDirectionCount, 1);
  assert.equal(counter.negativeDirectionCount, 1);

  // Frame 4: Track 2 also expires -> all per-track collections reach zero, cumulative counts preserved
  const pruned = counter.pruneExpiredTracks(new Set());
  assert.equal(pruned, 1);
  assert.equal(counter.getTrackedMemorySize(), 0);
  assert.equal(counter.countedIds.size, 0);
  assert.equal(counter.countedDirections.size, 0);
  assert.equal(counter.vehicleCount, 2);
  assert.equal(counter.positiveDirectionCount, 1);
  assert.equal(counter.negativeDirectionCount, 1);
});

// ---------------------------------------------------------------------------
// 3. Hungarian Solver & MultiObjectTracker
// ---------------------------------------------------------------------------

test('solveHungarianAssignment finds globally optimal 1-to-1 matches and respects cost gates', () => {
  // Greedy would pick (0,0)=0.2 leaving (1,1)=10.0 (total 10.2),
  // whereas optimal Hungarian picks (0,1)=0.3 and (1,0)=0.4 (total 0.7).
  const res = solveHungarianAssignment([
    [0.2, 0.3],
    [0.4, 10.0],
  ]);
  assert.equal(res.matches.length, 2);
  const pair0 = res.matches.find((m) => m.row === 0);
  const pair1 = res.matches.find((m) => m.row === 1);
  assert.equal(pair0?.col, 1);
  assert.equal(pair1?.col, 0);

  // Rectangular matrix with forbidden gate
  const rect = solveHungarianAssignment([
    [0.1, FORBIDDEN_ASSIGNMENT_COST, 0.8],
    [FORBIDDEN_ASSIGNMENT_COST, FORBIDDEN_ASSIGNMENT_COST, FORBIDDEN_ASSIGNMENT_COST],
  ]);
  assert.equal(rect.matches.length, 1);
  assert.equal(rect.matches[0].row, 0);
  assert.equal(rect.matches[0].col, 0);
  assert.deepEqual(rect.unmatchedRows, [1]);
  assert.deepEqual(rect.unmatchedCols.sort(), [1, 2]);
});

test('MultiObjectTracker tracks multiple close objects and crossing trajectories without ID swaps', () => {
  const tracker = new MultiObjectTracker({
    maxDistance: 55,
    minHitsToConfirm: 3,
    maxMissedFrames: 5,
  });

  assert.equal(
    computeIoU({ x: 0, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 10, h: 10 }),
    1,
  );
  assert.equal(
    computeIoU({ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 20, w: 10, h: 10 }),
    0,
  );

  // Two vehicles moving on crossing diagonal trajectories:
  // Vehicle A: (100, 100) moving (+22, +12) per frame
  // Vehicle B: (240, 100) moving (-22, +12) per frame
  // At t=3: A is at x=166, B is at x=174 (8px apart, overlapping boxes).
  // At t=4: A crosses to x=188 and B crosses to x=152.
  // A static position-only tracker swaps IDs here because 166 is closer to 152 (14px)
  // than to 188 (22px), whereas velocity prediction + Hungarian keeps both IDs locked.
  let idA = -1;
  let idB = -1;

  for (let t = 0; t <= 8; t++) {
    const detA = { x: 100 + t * 22, y: 100 + t * 12, w: 36, h: 28 };
    const detB = { x: 240 - t * 22, y: 100 + t * 12, w: 36, h: 28 };
    // Deliberately alternate detection array ordering to test assignment invariance
    const detections = t % 2 === 0 ? [detA, detB] : [detB, detA];
    const tracks = tracker.update(detections);

    assert.equal(tracks.length, 2);
    const trackNearA = tracks.find((tr) => Math.abs(tr.x - detA.x) < 2)!;
    const trackNearB = tracks.find((tr) => Math.abs(tr.x - detB.x) < 2)!;

    if (t === 0) {
      idA = trackNearA.id;
      idB = trackNearB.id;
      assert.notEqual(idA, idB);
      assert.equal(trackNearA.confirmed, false);
    } else {
      assert.equal(trackNearA.id, idA, `ID A swapped at frame ${t}`);
      assert.equal(trackNearB.id, idB, `ID B swapped at frame ${t}`);
    }

    if (t >= 2) {
      assert.equal(trackNearA.confirmed, true);
      assert.equal(trackNearB.confirmed, true);
    }
  }
});

test('MultiObjectTracker handles temporary disappearance, reappearance, deletion, and unique IDs', () => {
  const tracker = new MultiObjectTracker({
    maxDistance: 50,
    minHitsToConfirm: 3,
    maxMissedFrames: 3,
    maxTentativeMissedFrames: 1,
  });

  // Establish & confirm Track 0 moving +10px/frame in Y
  let trackId = -1;
  for (let f = 0; f < 3; f++) {
    const out = tracker.update([{ x: 200, y: 100 + f * 10, w: 40, h: 50 }]);
    assert.equal(out.length, 1);
    trackId = out[0].id;
  }
  assert.equal(tracker.registry.get(trackId)?.state, 'confirmed');

  // Temporary disappearance for 2 frames (<= maxMissedFrames=3)
  assert.equal(tracker.update([]).length, 0);
  assert.equal(tracker.update([]).length, 0);
  assert.ok(tracker.getActiveTrackIds().has(trackId));

  // Reappears near predicted position (y ~ 150) -> preserves original ID!
  const reappeared = tracker.update([{ x: 200, y: 150, w: 40, h: 50 }]);
  assert.equal(reappeared.length, 1);
  assert.equal(reappeared[0].id, trackId);

  // Disappears for 4 consecutive frames (> maxMissedFrames=3) -> deleted
  for (let m = 0; m < 4; m++) {
    tracker.update([]);
  }
  assert.equal(tracker.getActiveTrackIds().has(trackId), false);
  assert.equal(tracker.registry.size, 0);

  // New detection at same spot gets a strictly new monotonic ID (no duplicate ID reuse)
  const respawned = tracker.update([{ x: 200, y: 150, w: 40, h: 50 }]);
  assert.equal(respawned.length, 1);
  assert.notEqual(respawned[0].id, trackId);
  assert.ok(respawned[0].id > trackId);
  assert.equal(respawned[0].confirmed, false);

  // Unmatched tentative track expires quickly after maxTentativeMissedFrames
  tracker.update([]);
  tracker.update([]);
  assert.equal(tracker.registry.size, 0);
});

// ---------------------------------------------------------------------------
// 4. AdaptiveGaussianBackgroundSubtractor
// ---------------------------------------------------------------------------

test('AdaptiveGaussianBackgroundSubtractor detects moving vehicles, suppresses shadows, and reuses buffers', () => {
  const detector = new AdaptiveGaussianBackgroundSubtractor();
  const w = 160;
  const h = 90;

  // Train background on warm daytime asphalt (150, 145, 140)
  const roadBg = makeSolidRgba(w, h, 150, 145, 140);
  let prevGrayRef: Uint8Array | null = null;
  let prevMaskRef: Uint8Array | null = null;
  for (let i = 0; i < 4; i++) {
    const out = detector.detect(roadBg, w, h, DAY_SETTINGS, 1280, 720);
    assert.equal(out.detections.length, 0);
    if (i > 0) {
      // Zero per-frame typed-array reallocations in steady state
      assert.equal(out.roiGray, prevGrayRef);
      assert.equal(out.roiMask, prevMaskRef);
      assert.equal(out.reinitialized, false);
    }
    prevGrayRef = out.roiGray;
    prevMaskRef = out.roiMask;
  }

  // Cast a soft shadow (0.68x luminance, same chromaticity -> RGB ~ 102, 99, 95) inside DAY ROI (y 22..72)
  const shadowFrame = makeSolidRgba(w, h, 150, 145, 140);
  drawRectRgba(shadowFrame, w, h, 50, 32, 22, 22, 102, 99, 95);

  const shadowSuppressed = detector.detect(
    shadowFrame,
    w,
    h,
    { ...DAY_SETTINGS, detectShadows: true },
    1280,
    720,
  );
  assert.ok(shadowSuppressed.shadowPixelCount > 200);
  assert.equal(shadowSuppressed.detections.length, 0);

  // With shadow suppression disabled, the same darkened blob is detected
  const shadowUnsuppressed = detector.detect(
    shadowFrame,
    w,
    h,
    { ...DAY_SETTINGS, detectShadows: false },
    1280,
    720,
  );
  assert.equal(shadowUnsuppressed.detections.length, 1);

  // Real colored vehicle (red car) is detected even with shadow suppression enabled
  const carFrame = makeSolidRgba(w, h, 150, 145, 140);
  drawRectRgba(carFrame, w, h, 60, 34, 18, 22, 210, 40, 35);
  const carOut = detector.detect(
    carFrame,
    w,
    h,
    { ...DAY_SETTINGS, detectShadows: true },
    1280,
    720,
  );
  assert.equal(carOut.detections.length, 1);
  assert.ok(carOut.foregroundPixelCount > 100);
});

test('AdaptiveGaussianBackgroundSubtractor handles ROI changes, resets, and speckle noise filtering', () => {
  const detector = new AdaptiveGaussianBackgroundSubtractor();
  const w = 160;
  const h = 90;
  const bg = makeSolidRgba(w, h, 30, 34, 40);

  detector.detect(bg, w, h, NIGHT_SETTINGS, 1280, 720);
  detector.detect(bg, w, h, NIGHT_SETTINGS, 1280, 720);

  // Single-pixel speckle noise should be stripped by 3x3 morphological opening
  const noisy = makeSolidRgba(w, h, 30, 34, 40);
  drawRectRgba(noisy, w, h, 70, 45, 1, 1, 250, 250, 250);
  drawRectRgba(noisy, w, h, 90, 50, 1, 1, 250, 250, 250);
  const noisyOut = detector.detect(noisy, w, h, NIGHT_SETTINGS, 1280, 720);
  assert.equal(noisyOut.detections.length, 0);
  assert.equal(noisyOut.foregroundPixelCount, 0);

  // Changing ROI boundaries reinitializes cleanly without throwing
  const newRoiSettings: SceneSettings = {
    ...NIGHT_SETTINGS,
    roiStart: 0.2,
    roiEnd: 0.7,
  };
  const roiChanged = detector.detect(bg, w, h, newRoiSettings, 1280, 720);
  assert.equal(roiChanged.reinitialized, true);
  assert.equal(roiChanged.detections.length, 0);
  assert.equal(detector.getFrameCount(), 1);

  // Explicit reset clears frame counter
  detector.reset();
  assert.equal(detector.getFrameCount(), 0);
});

// ---------------------------------------------------------------------------
// 5. Road Occupancy (%) & Motion Index
// ---------------------------------------------------------------------------

test('MotionAndOccupancyAnalyzer separates Road Occupancy (%) from gradient Motion Index', () => {
  const analyzer = new MotionAndOccupancyAnalyzer(10);
  const w = 80;
  const h = 40;
  const totalPixels = w * h;

  // Verify exact Road Occupancy % calculation and congestion thresholds
  const emptyMask = new Uint8Array(totalPixels);
  assert.equal(computeRoadOccupancyPct(emptyMask), 0);
  assert.equal(classifyOccupancyLevel(0), 'Free');

  const quarterMask = new Uint8Array(totalPixels);
  quarterMask.fill(255, 0, totalPixels / 4);
  assert.equal(computeRoadOccupancyPct(quarterMask), 25);
  assert.equal(classifyOccupancyLevel(12), 'Moderate');
  assert.equal(classifyOccupancyLevel(25), 'Heavy');

  // Static frames -> Motion Index = 0, even if a mask reports 25% occupancy!
  const staticGray = new Uint8Array(totalPixels).fill(40);
  analyzer.update(staticGray, w, h, quarterMask);
  const second = analyzer.update(staticGray, w, h, quarterMask);
  assert.equal(second.motionIndex, 0);
  assert.equal(second.avgMotionIndex, 0);
  assert.equal(second.roadOccupancyPct, 25);
  assert.equal(second.avgRoadOccupancyPct, 25);
  assert.equal(second.occupancyLevel, 'Heavy');

  // Moving block across 12 frames -> positive Motion Index, rolling history capped at 10
  let lastAvgMotion = 0;
  let lastHistLen = 0;
  for (let step = 0; step < 12; step++) {
    const frame = new Uint8Array(totalPixels).fill(30);
    const startX = 8 + step * 3;
    for (let y = 10; y < 26; y++) {
      for (let x = startX; x < startX + 14; x++) {
        frame[y * w + x] = 220;
      }
    }
    const m = analyzer.update(frame, w, h, emptyMask, 0);
    lastAvgMotion = m.avgMotionIndex;
    lastHistLen = m.motionHistory.length;
  }
  assert.ok(lastAvgMotion > 0);
  assert.equal(lastHistLen, 10);

  // ROI dimension change cleanly resets histories
  const smaller = new Uint8Array(40 * 20).fill(30);
  const resized = analyzer.update(smaller, 40, 20, new Uint8Array(40 * 20), 0);
  assert.equal(resized.motionIndex, 0);
  assert.equal(resized.motionHistory.length, 0);
});

// ---------------------------------------------------------------------------
// 6. Video Upload Validation & State Transitions
// ---------------------------------------------------------------------------

test('videoValidator validates file size, MIME/extension, media errors, and metadata', () => {
  assert.equal(
    validateVideoFile({ name: 'highway.mp4', size: 1024 * 1024, type: 'video/mp4' }).valid,
    true,
  );
  assert.equal(
    validateVideoFile({ name: 'clip.mov', size: 5000, type: '' }).valid,
    true,
  );

  const emptyRes = validateVideoFile({ name: 'empty.mp4', size: 0, type: 'video/mp4' });
  assert.equal(emptyRes.valid, false);
  if (!emptyRes.valid) assert.equal(emptyRes.code, 'empty_file');

  const bigRes = validateVideoFile({
    name: 'huge.mp4',
    size: MAX_VIDEO_FILE_BYTES + 1,
    type: 'video/mp4',
  });
  assert.equal(bigRes.valid, false);
  if (!bigRes.valid) assert.equal(bigRes.code, 'file_too_large');

  const badType = validateVideoFile({
    name: 'photo.png',
    size: 4096,
    type: 'image/png',
  });
  assert.equal(badType.valid, false);
  if (!badType.valid) assert.equal(badType.code, 'unsupported_type');

  assert.equal(classifyVideoMediaError(3).code, 'corrupt_decode');
  assert.equal(classifyVideoMediaError(4).code, 'unsupported_codec');

  const validMeta = extractVideoMetadata(
    { videoWidth: 1920, videoHeight: 1080, duration: 42.6 },
    'cam.mp4',
    4_500_000,
  );
  assert.equal(validMeta.validDimensions, true);
  assert.equal(formatDuration(validMeta.durationSec), '0:43');
  assert.match(formatFileSize(validMeta.fileSizeBytes), /MB/);

  const audioOnlyMeta = extractVideoMetadata(
    { videoWidth: 0, videoHeight: 0, duration: 15 },
    'audio.mp4',
    1024,
  );
  assert.equal(audioOnlyMeta.validDimensions, false);
});

test('transitionVideoState handles load, seek CV invalidation, end-of-video, restart, and error', () => {
  let state = createInitialVideoInputState();
  assert.equal(state.phase, 'idle');

  state = transitionVideoState(state, { type: 'LOAD_START' });
  assert.equal(state.phase, 'loading');

  // Invalid 0x0 metadata transitions to error
  const invalidState = transitionVideoState(state, {
    type: 'METADATA_LOADED',
    metadata: {
      fileName: 'bad.mp4',
      fileSizeBytes: 1000,
      width: 0,
      height: 0,
      durationSec: 10,
      validDimensions: false,
    },
  });
  assert.equal(invalidState.phase, 'error');
  assert.ok(invalidState.errorMessage);

  // Valid metadata -> ready -> play -> seek -> end -> restart
  state = transitionVideoState(state, {
    type: 'METADATA_LOADED',
    metadata: {
      fileName: 'road.mp4',
      fileSizeBytes: 2_000_000,
      width: 1280,
      height: 720,
      durationSec: 20,
      validDimensions: true,
    },
  });
  assert.equal(state.phase, 'ready');
  assert.equal(state.needsCvReset, true);

  state = transitionVideoState(state, { type: 'CV_RESET_APPLIED' });
  assert.equal(state.needsCvReset, false);

  state = transitionVideoState(state, { type: 'PLAY' });
  assert.equal(state.phase, 'playing');

  // Seeking must flag needsCvReset = true
  state = transitionVideoState(state, {
    type: 'SEEK_COMPLETE',
    timeSec: 12.5,
    wasPlaying: true,
  });
  assert.equal(state.phase, 'playing');
  assert.equal(state.currentTimeSec, 12.5);
  assert.equal(state.needsCvReset, true);

  // Reaching end of video transitions cleanly to ended
  state = transitionVideoState(state, { type: 'ENDED' });
  assert.equal(state.phase, 'ended');
  assert.equal(state.currentTimeSec, 20);

  // Restart returns to t=0 in playing state with CV reset required
  state = transitionVideoState(state, { type: 'RESTART' });
  assert.equal(state.phase, 'playing');
  assert.equal(state.currentTimeSec, 0);
  assert.equal(state.needsCvReset, true);
});

// ---------------------------------------------------------------------------
// 7. Pipeline Performance Monitor
// ---------------------------------------------------------------------------

test('PipelinePerfMonitor accurately measures Frame Pipeline Latency, Processing FPS, estimated drops, and optional stage averages', () => {
  const monitor = new PipelinePerfMonitor(30, 20);

  // Record 20 frames without stage timings -> stages must remain null (never unmeasured)
  let ts = 1000;
  for (let i = 0; i < 20; i++) {
    const pipelineMs = i === 19 ? 18 : 2;
    monitor.recordFrame(pipelineMs, ts);
    ts += 33.333;
  }

  const snap = monitor.getSnapshot(ts - 33.333);
  assert.ok(snap.processingFps >= 29 && snap.processingFps <= 31);
  assert.equal(snap.avgFramePipelineMs, 2.8);
  assert.equal(snap.p95FramePipelineMs, 2); // 19th sorted element (index 18) is 2, 20th is 18
  assert.equal(snap.estimatedDroppedFrames, 0);
  assert.equal(snap.stages, null);

  // Simulate a 100ms frame stall (3 intervals -> 2 estimated dropped frames)
  monitor.recordFrame(4, ts + 66.667);
  const afterDrop = monitor.getSnapshot(ts + 66.667);
  assert.ok(afterDrop.estimatedDroppedFrames >= 2);

  // Pause and resume 5 seconds later -> markResumed prevents false drop inflation
  const dropsBeforePause = afterDrop.estimatedDroppedFrames;
  monitor.markResumed();
  monitor.recordFrame(3, ts + 5100);
  assert.equal(
    monitor.getSnapshot(ts + 5100).estimatedDroppedFrames,
    dropsBeforePause,
  );

  // Verify real measured stage durations are averaged accurately when supplied
  const stagedMonitor = new PipelinePerfMonitor(30, 10);
  const scratch = {
    captureMs: 0,
    detectionMs: 0,
    trackingMs: 0,
    analyticsMs: 0,
    renderingMs: 0,
  };
  scratch.captureMs = 2.0;
  scratch.detectionMs = 3.0;
  scratch.trackingMs = 0.5;
  scratch.analyticsMs = 0.5;
  scratch.renderingMs = 4.0;
  stagedMonitor.recordFrame(10.0, 1000, scratch);

  scratch.captureMs = 4.0;
  scratch.detectionMs = 5.0;
  scratch.trackingMs = 1.5;
  scratch.analyticsMs = 0.5;
  scratch.renderingMs = 6.0;
  stagedMonitor.recordFrame(17.0, 1033.333, scratch);

  const stagedSnap = stagedMonitor.getSnapshot(1033.333);
  assert.equal(stagedSnap.avgFramePipelineMs, 13.5);
  assert.ok(stagedSnap.stages !== null);
  assert.equal(stagedSnap.stages.captureMs, 3);
  assert.equal(stagedSnap.stages.detectionMs, 4);
  assert.equal(stagedSnap.stages.trackingMs, 1);
  assert.equal(stagedSnap.stages.analyticsMs, 0.5);
  assert.equal(stagedSnap.stages.renderingMs, 5);
});

// ---------------------------------------------------------------------------
// 8. Webcam Error Classification & Stream Cleanup
// ---------------------------------------------------------------------------

test('classifyCameraError maps NotAllowedError to denied with friendly uploaded-video fallback copy', () => {
  const deniedErr = Object.assign(new Error('Permission dismissed'), {
    name: 'NotAllowedError',
  });
  const denied = classifyCameraError(deniedErr);
  assert.equal(denied.status, 'denied');
  assert.match(denied.title, /denied/i);
  assert.match(denied.message, /uploaded video/i);

  const notFound = classifyCameraError(
    Object.assign(new Error('Requested device not found'), {
      name: 'NotFoundError',
    }),
  );
  assert.equal(notFound.status, 'error');
  assert.match(notFound.title, /no camera/i);
});

test('stopMediaStream stops every track and clears onended handlers safely', () => {
  let stopCalls = 0;
  const trackA = {
    onended: () => {},
    stop: () => {
      stopCalls += 1;
    },
  };
  const trackB = {
    onended: () => {},
    stop: () => {
      stopCalls += 1;
    },
  };

  const count = stopMediaStream({ getTracks: () => [trackA, trackB] });
  assert.equal(count, 2);
  assert.equal(stopCalls, 2);
  assert.equal(trackA.onended, null);
  assert.equal(trackB.onended, null);
  assert.equal(stopMediaStream(null), 0);
});

// ---------------------------------------------------------------------------
// 9. Phase 2 — YOLOX Manifest, Checksum, Tensor Shapes & Config Validation
// ---------------------------------------------------------------------------

test('YOLOX model manifest, tensor shape validation, SHA-256 verification, and config validation', async () => {
  const validManifest = validateModelManifest(YOLOX_TINY_MANIFEST);
  assert.equal(validManifest.valid, true);
  assert.equal(expectedYoloxAnchorCount(416, 416, [8, 16, 32]), 3549);
  assert.equal(expectedYoloxAnchorCount(640, 640, [8, 16, 32]), 8400);

  // Invalid manifest (bad SHA-256 & mismatched anchor count) is rejected
  const badManifest = validateModelManifest({
    ...YOLOX_TINY_MANIFEST,
    sha256: 'not-a-sha',
    outputShape: [1, 100, 85],
  });
  assert.equal(badManifest.valid, false);
  assert.ok(badManifest.errors.length >= 2);

  // Tensor shape validation accepts real 416x416 / 3549 and 640x640 / 8400 shapes
  const ok416 = validateYoloxTensorShapes([1, 3, 416, 416], [1, 3549, 85]);
  assert.equal(ok416.valid, true);
  assert.equal(ok416.inputWidth, 416);

  const ok640 = validateYoloxTensorShapes([1, 3, 640, 640], [1, 8400, 85]);
  assert.equal(ok640.valid, true);
  assert.equal(ok640.inputWidth, 640);

  // Reject wrong channel count or mismatched anchor count
  assert.equal(
    validateYoloxTensorShapes([1, 1, 416, 416], [1, 3549, 85]).valid,
    false,
  );
  assert.equal(
    validateYoloxTensorShapes([1, 3, 416, 416], [1, 8400, 85]).valid,
    false,
  );

  // SHA-256 verification matches deterministic bytes and rejects tampered bytes
  const sampleBytes = new TextEncoder().encode('visionflow-yolox-checksum-test');
  const expectedSha =
    (await verifyModelChecksum(sampleBytes, '0'.repeat(64))).actualSha256;
  const passCheck = await verifyModelChecksum(sampleBytes, expectedSha);
  assert.equal(passCheck.valid, true);

  const tampered = new Uint8Array(sampleBytes);
  tampered[0] ^= 0xff;
  const failCheck = await verifyModelChecksum(tampered, expectedSha);
  assert.equal(failCheck.valid, false);

  // Runtime config validation clamps out-of-range values & strips non-vehicle COCO IDs
  const validated = validateYoloxConfig({
    confidenceThreshold: 1.5,
    nmsIouThreshold: 0.01,
    maxDetections: 999,
    allowedClassIds: [0, 2, 7, 99, 2],
    frameInterval: 0,
    providerPreference: 'wasm',
  });
  assert.equal(validated.confidenceThreshold, 0.95);
  assert.equal(validated.nmsIouThreshold, 0.1);
  assert.equal(validated.maxDetections, 300);
  assert.deepEqual(validated.allowedClassIds, [2, 7]);
  assert.equal(validated.frameInterval, 1);
  assert.equal(validated.providerPreference, 'wasm');

  // Verify COCO vehicle class map integrity
  assert.equal(VEHICLE_COCO_ID_MAP[2], 'Car');
  assert.equal(VEHICLE_COCO_ID_MAP[5], 'Bus');
  assert.equal(VEHICLE_COCO_ID_MAP[7], 'Truck');
  assert.equal(isAllowedVehicleClass(2, DEFAULT_ALLOWED_VEHICLE_CLASS_IDS), true);
  assert.equal(isAllowedVehicleClass(0, DEFAULT_ALLOWED_VEHICLE_CLASS_IDS), false); // Person excluded
});

// ---------------------------------------------------------------------------
// 10. Phase 2 — YOLOX Preprocessing (Letterbox, BGR [0,255], NCHW)
// ---------------------------------------------------------------------------

test('preprocessRgbaBuffer preserves aspect ratio with top-left 114 padding, BGR order, and [0,255] NCHW layout', () => {
  const srcW = 1280;
  const srcH = 720;
  // Solid pixel (R=200, G=100, B=50)
  const rgba = makeSolidRgba(srcW, srcH, 200, 100, 50);

  const out = preprocessRgbaBuffer(rgba, srcW, srcH, YOLOX_TINY_MANIFEST.preprocessing);
  assert.deepEqual(out.dims, [1, 3, 416, 416]);
  assert.equal(out.resizedWidth, 416);
  assert.equal(out.resizedHeight, 234); // Math.floor(720 * 416 / 1280) = 234
  assert.ok(Math.abs(out.ratio - 416 / 1280) < 1e-6);

  const plane = 416 * 416;
  // Top-left active pixel (0, 0): BGR order -> C0=B(50), C1=G(100), C2=R(200)
  assert.equal(out.tensorData[0], 50);
  assert.equal(out.tensorData[plane], 100);
  assert.equal(out.tensorData[2 * plane], 200);

  // Bottom letterbox padding row (y = 300 > 234): all 3 channels padded with 114
  const padIdx = 300 * 416 + 10;
  assert.equal(out.tensorData[padIdx], 114);
  assert.equal(out.tensorData[plane + padIdx], 114);
  assert.equal(out.tensorData[2 * plane + padIdx], 114);
});

// ---------------------------------------------------------------------------
// 11. Phase 2 — YOLOX Raw Grid/Stride Decoding & Class-Aware NMS
// ---------------------------------------------------------------------------

test('decodeYoloxOutput decodes raw grid/stride offsets, filters COCO vehicles, runs class-aware NMS, and rejects invalid shapes', () => {
  const postSpec = YOLOX_TINY_MANIFEST.postprocessing;
  const grid = getYoloxGridTable(416, 416, postSpec.strides);
  assert.equal(grid.totalAnchors, 3549);

  // Helper to encode a target box in 416x416 letterboxed space at anchor index `idx`
  const raw = new Float32Array(3549 * 85);
  const encodeBox = (
    anchorIdx: number,
    cxInput: number,
    cyInput: number,
    wInput: number,
    hInput: number,
    objConf: number,
    classId: number,
    classProb: number,
  ) => {
    const base = anchorIdx * 85;
    const stride = grid.strides[anchorIdx];
    raw[base + 0] = cxInput / stride - grid.gridX[anchorIdx];
    raw[base + 1] = cyInput / stride - grid.gridY[anchorIdx];
    raw[base + 2] = Math.log(wInput / stride);
    raw[base + 3] = Math.log(hInput / stride);
    raw[base + 4] = objConf;
    raw[base + 5 + classId] = classProb;
  };

  // Scale for 1280x720 -> 416x416 is 0.325
  const ratio = 416 / 1280;
  const prepMeta = {
    tensorData: new Float32Array(0),
    dims: [1, 3, 416, 416] as [1, 3, number, number],
    sourceWidth: 1280,
    sourceHeight: 720,
    inputWidth: 416,
    inputHeight: 416,
    resizedWidth: 416,
    resizedHeight: 234,
    ratio,
    padX: 0,
    padY: 0,
  };

  // 1) Car at source (x=200, y=200, w=120, h=80) -> cx=260, cy=240
  encodeBox(100, 260 * ratio, 240 * ratio, 120 * ratio, 80 * ratio, 0.9, 2, 0.92);
  // 2) Duplicate overlapping Car with lower score -> MUST be suppressed by class-aware NMS
  encodeBox(101, 264 * ratio, 242 * ratio, 120 * ratio, 80 * ratio, 0.7, 2, 0.8);
  // 3) Overlapping Truck at same spot -> MUST survive because NMS is class-aware
  encodeBox(102, 262 * ratio, 241 * ratio, 130 * ratio, 90 * ratio, 0.85, 7, 0.85);
  // 4) Person (COCO ID 0) with high confidence -> MUST be filtered out
  encodeBox(200, 600 * ratio, 300 * ratio, 60 * ratio, 140 * ratio, 0.95, 0, 0.95);
  // 5) Low-confidence Bus (0.4 * 0.5 = 0.20 < 0.35) -> MUST be filtered out
  encodeBox(300, 800 * ratio, 350 * ratio, 160 * ratio, 100 * ratio, 0.4, 5, 0.5);

  const dets = decodeYoloxOutput(raw, [1, 3549, 85], prepMeta, postSpec, {
    confidenceThreshold: 0.35,
    nmsIouThreshold: 0.45,
    maxDetections: 100,
    allowedClassIds: [1, 2, 3, 5, 7],
  });

  assert.equal(dets.length, 2);
  const car = dets.find((d) => d.className === 'Car');
  const truck = dets.find((d) => d.className === 'Truck');
  assert.ok(car);
  assert.ok(truck);
  assert.equal(car.source, 'yolox');
  assert.ok(Math.abs(car.x - 200) <= 2);
  assert.ok(Math.abs(car.y - 200) <= 2);
  assert.ok(Math.abs(car.width - 120) <= 2);
  assert.ok(Math.abs(car.height - 80) <= 2);
  assert.ok(Math.abs((car.confidence ?? 0) - 0.828) < 0.01);

  // Empty tensor produces zero detections cleanly
  const empty = decodeYoloxOutput(
    new Float32Array(3549 * 85),
    [1, 3549, 85],
    prepMeta,
    postSpec,
    {
      confidenceThreshold: 0.35,
      nmsIouThreshold: 0.45,
      maxDetections: 100,
      allowedClassIds: [1, 2, 3, 5, 7],
    },
  );
  assert.equal(empty.length, 0);

  // Direct NMS unit checks
  assert.equal(
    computeBoxIoUXyxy(
      { x1: 0, y1: 0, x2: 10, y2: 10, classId: 2, confidence: 0.9 },
      { x1: 0, y1: 0, x2: 10, y2: 10, classId: 2, confidence: 0.8 },
    ),
    1,
  );
  const nmsKept = applyClassAwareNms(
    [
      { x1: 10, y1: 10, x2: 60, y2: 60, confidence: 0.9, classId: 2 },
      { x1: 12, y1: 12, x2: 62, y2: 62, confidence: 0.7, classId: 2 },
      { x1: 12, y1: 12, x2: 62, y2: 62, confidence: 0.65, classId: 7 },
    ],
    0.45,
    10,
  );
  assert.equal(nmsKept.length, 2);

  // Invalid tensor shape throws explicitly
  assert.throws(() =>
    decodeYoloxOutput(
      new Float32Array(100),
      [1, 100, 85],
      prepMeta,
      postSpec,
      {
        confidenceThreshold: 0.35,
        nmsIouThreshold: 0.45,
        maxDetections: 100,
        allowedClassIds: [2],
      },
    ),
  );
});

// ---------------------------------------------------------------------------
// 12. Phase 2 — YOLOXVehicleDetector with Mock Session + Classical Adapter
// ---------------------------------------------------------------------------

test('YOLOXVehicleDetector executes full pipeline with mock ONNX session and updates config without reloading', async () => {
  let runCalls = 0;
  let disposed = false;
  const grid = getYoloxGridTable(416, 416, [8, 16, 32]);
  const scale = 416 / 1280;

  const mockAdapter: YoloxSessionAdapter = {
    inputName: 'images',
    outputName: 'output',
    inputWidth: 416,
    inputHeight: 416,
    async run(_tensorData, dims) {
      runCalls += 1;
      assert.deepEqual(dims, [1, 3, 416, 416]);
      const out = new Float32Array(3549 * 85);
      // Put a Bus (class 5) at source center (640, 360), size 160x100, score 0.8 * 0.75 = 0.60
      const idx = 500;
      const base = idx * 85;
      const stride = grid.strides[idx];
      out[base + 0] = (640 * scale) / stride - grid.gridX[idx];
      out[base + 1] = (360 * scale) / stride - grid.gridY[idx];
      out[base + 2] = Math.log((160 * scale) / stride);
      out[base + 3] = Math.log((100 * scale) / stride);
      out[base + 4] = 0.8;
      out[base + 5 + 5] = 0.75;
      return { outputData: out, outputDims: [1, 3549, 85], inferenceMs: 12.4 };
    },
    async dispose() {
      disposed = true;
    },
  };

  const detector = new YOLOXVehicleDetector({
    sessionAdapter: mockAdapter,
    config: { ...DEFAULT_YOLOX_CONFIG, confidenceThreshold: 0.35 },
  });

  const rgba = makeSolidRgba(1280, 720, 40, 45, 50);
  const res1 = await detector.detect({ rgba, sourceWidth: 1280, sourceHeight: 720 });
  assert.equal(runCalls, 1);
  assert.equal(res1.detections.length, 1);
  assert.equal(res1.detections[0].className, 'Bus');
  assert.equal(res1.inferenceMs, 12.4);
  assert.ok(res1.preprocessMs >= 0);
  assert.ok(res1.postprocessMs >= 0);

  // Raise threshold above 0.60 without reloading session -> filters out Bus
  detector.updateConfig({ confidenceThreshold: 0.75 });
  const res2 = await detector.detect({ rgba, sourceWidth: 1280, sourceHeight: 720 });
  assert.equal(runCalls, 2);
  assert.equal(res2.detections.length, 0);

  await detector.dispose();
  assert.equal(disposed, true);

  // Verify ClassicalVehicleDetector adapter labels objects honestly as 'Moving Object'
  const classical = new ClassicalVehicleDetector();
  assert.equal(classical.getCapabilities().supportsSemanticClassification, false);
  const bg = makeSolidRgba(160, 90, 140, 140, 140);
  classical.detect({ rgba: bg, analysisWidth: 160, analysisHeight: 90, settings: DAY_SETTINGS, outputWidth: 1280, outputHeight: 720 });
  classical.detect({ rgba: bg, analysisWidth: 160, analysisHeight: 90, settings: DAY_SETTINGS, outputWidth: 1280, outputHeight: 720 });
  const moved = makeSolidRgba(160, 90, 140, 140, 140);
  drawRectRgba(moved, 160, 90, 60, 34, 20, 22, 220, 35, 35);
  const cOut = classical.detect({ rgba: moved, analysisWidth: 160, analysisHeight: 90, settings: DAY_SETTINGS, outputWidth: 1280, outputHeight: 720 });
  assert.equal(cOut.detections.length, 1);
  assert.equal(cOut.detections[0].className, 'Moving Object');
  assert.equal(cOut.detections[0].source, 'classical');
  assert.equal(cOut.detections[0].confidence, undefined);
});

// ---------------------------------------------------------------------------
// 13. Phase 2 — Tracker Class Stability Voting & Class-Wise Vehicle Counting
// ---------------------------------------------------------------------------

test('MultiObjectTracker stabilizes vehicle class via confidence voting and VehicleCounter tracks class-wise directional totals', () => {
  const tracker = new MultiObjectTracker({ maxDistance: 60, minHitsToConfirm: 3 });
  const counter = new VehicleCounter();
  const line: CountingLineConfig = { orientation: 'horizontal', position: 400 };

  // Frame 1: Car (0.77) above line (cy = 340), Truck (0.85) below line (cy = 440)
  const f1 = tracker.update([
    { x: 200, y: 310, w: 80, h: 60, classId: 2, className: 'Car', confidence: 0.77, source: 'yolox' },
    { x: 500, y: 400, w: 110, h: 80, classId: 7, className: 'Truck', confidence: 0.85, source: 'yolox' },
  ]);
  counter.evaluate(f1, 0, line, 1, 'DAY', tracker.getActiveTrackIds());

  // Frame 2: Car (0.84) moves to cy = 380; Truck (0.88) moves to cy = 415
  const f2 = tracker.update([
    { x: 200, y: 350, w: 80, h: 60, classId: 2, className: 'Car', confidence: 0.84, source: 'yolox' },
    { x: 500, y: 375, w: 110, h: 80, classId: 7, className: 'Truck', confidence: 0.88, source: 'yolox' },
  ]);
  counter.evaluate(f2, 0, line, 2, 'DAY', tracker.getActiveTrackIds());

  // Frame 3: Car crosses down (cy = 420) WITH transient low-confidence flicker to Truck (0.51)!
  // Confidence-weighted voting MUST preserve 'Car' instead of flickering to 'Truck'.
  // Truck crosses up (cy = 380).
  const f3 = tracker.update([
    { x: 200, y: 390, w: 80, h: 60, classId: 7, className: 'Truck', confidence: 0.51, source: 'yolox' },
    { x: 500, y: 340, w: 110, h: 80, classId: 7, className: 'Truck', confidence: 0.90, source: 'yolox' },
  ]);

  const carTrack = f3.find((t) => Math.abs(t.x - 200) < 5);
  const truckTrack = f3.find((t) => Math.abs(t.x - 500) < 5);
  assert.ok(carTrack);
  assert.ok(truckTrack);
  assert.equal(carTrack.className, 'Car', 'Transient low-conf Truck detection must not flip confirmed Car track');
  assert.equal(truckTrack.className, 'Truck');

  const res = counter.evaluate(f3, 0, line, 3, 'DAY', tracker.getActiveTrackIds());
  assert.equal(res.vehicleCount, 2);
  assert.equal(res.positiveDirectionCount, 1);
  assert.equal(res.negativeDirectionCount, 1);
  assert.equal(res.classCounts.Car, 1);
  assert.equal(res.classCounts.Truck, 1);
  assert.equal(res.directionalClassCounts.down.Car, 1);
  assert.equal(res.directionalClassCounts.up.Truck, 1);
  assert.equal(res.newlyCounted.find((e) => e.className === 'Car')?.direction, 'down');
  assert.equal(res.newlyCounted.find((e) => e.className === 'Truck')?.direction, 'up');
});

// ---------------------------------------------------------------------------
// 14. Phase 2 — PerfMonitor YOLOX Stages & Comparison Lab Export/Findings
// ---------------------------------------------------------------------------

test('PipelinePerfMonitor tracks YOLOX stage timings & skipped frames; ComparisonLab builds honest CSV & findings', () => {
  const perf = new PipelinePerfMonitor(30, 10);
  perf.recordFrame(60, 1000, {
    captureMs: 2,
    detectionMs: 52,
    trackingMs: 1,
    analyticsMs: 1,
    renderingMs: 4,
    preprocessMs: 5,
    inferenceMs: 44,
    postprocessMs: 3,
  });
  perf.recordFrame(50, 1060, {
    captureMs: 2,
    detectionMs: 42,
    trackingMs: 1,
    analyticsMs: 1,
    renderingMs: 4,
    preprocessMs: 3,
    inferenceMs: 36,
    postprocessMs: 3,
  });
  perf.recordSkippedFrames(3);

  const snap = perf.getSnapshot(1060);
  assert.ok(snap.yoloxStages !== null);
  assert.equal(snap.yoloxStages.preprocessMs, 4);
  assert.equal(snap.yoloxStages.inferenceMs, 40);
  assert.equal(snap.yoloxStages.postprocessMs, 3);
  assert.ok(snap.estimatedDroppedFrames >= 3);

  perf.reset();
  assert.equal(perf.getSnapshot().yoloxStages, null);

  const classicalRun: ComparisonRunRecord = {
    id: 'run-c',
    recordedAtIso: '2026-12-15T10:00:00.000Z',
    method: 'classical',
    modelName: 'Adaptive Single-Gaussian',
    executionProvider: 'canvas-cpu',
    sourceLabel: 'traffic.mp4',
    videoResolution: '1280×720',
    roiRange: '25%-80%',
    lineConfig: 'horizontal @ 58%',
    framesProcessed: 100,
    processingFps: 29.8,
    avgFramePipelineMs: 4.5,
    p95FramePipelineMs: 7.2,
    avgInferenceMs: null,
    modelInitMs: 0,
    estimatedDroppedFrames: 0,
    totalDetections: 340,
    totalCounted: 12,
    positiveDirectionCount: 7,
    negativeDirectionCount: 5,
    classCounts: { Car: 0, Truck: 0, Bus: 0, Motorcycle: 0, Bicycle: 0, 'Moving Object': 12 },
    avgRoadOccupancyPct: 8.4,
  };

  const yoloxRun: ComparisonRunRecord = {
    id: 'run-y',
    recordedAtIso: '2026-12-15T10:02:00.000Z',
    method: 'yolox',
    modelName: 'YOLOX-Tiny (416×416)',
    executionProvider: 'wasm',
    sourceLabel: 'traffic.mp4',
    videoResolution: '1280×720',
    roiRange: '25%-80%',
    lineConfig: 'horizontal @ 58%',
    framesProcessed: 100,
    processingFps: 9.2,
    avgFramePipelineMs: 104.5,
    p95FramePipelineMs: 128.0,
    avgInferenceMs: 92.1,
    modelInitMs: 620,
    estimatedDroppedFrames: 18,
    totalDetections: 410,
    totalCounted: 11,
    positiveDirectionCount: 6,
    negativeDirectionCount: 5,
    classCounts: { Car: 8, Truck: 2, Bus: 1, Motorcycle: 0, Bicycle: 0, 'Moving Object': 0 },
    avgRoadOccupancyPct: null,
  };

  const csv = buildComparisonCsv([classicalRun, yoloxRun]);
  assert.ok(csv.includes(COMPARISON_DISCLAIMER));
  assert.ok(csv.includes('YOLOX-Tiny (416×416)'));
  assert.ok(csv.includes('N/A'));

  const findings = generateOperationalFindings(classicalRun, yoloxRun);
  assert.ok(findings.length >= 3);
  const combined = findings.join(' ');
  assert.match(combined, /do not indicate ground-truth accuracy/i);
  assert.doesNotMatch(combined, /\bmAP\b/i);
});


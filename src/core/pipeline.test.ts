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

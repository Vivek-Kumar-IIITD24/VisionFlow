import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY_SETTINGS, NIGHT_SETTINGS } from './config';
import { analyzeScene, computeMeanBrightness } from './sceneAnalyzer';
import { EuclideanDistTracker, VehicleCounter } from './tracker';
import { BackgroundSubtractorDetector } from './detector';
import { MotionDensityEstimator } from './densityEstimator';
import { classifyCameraError, stopMediaStream } from './webcamState';

function makeSolidRgba(width: number, height: number, r: number, g: number, b: number): Uint8ClampedArray {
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

  // Manual override preserves detectedMode while switching effective settings
  const forcedDay = analyzeScene(darkFrame, 'DAY');
  assert.equal(forcedDay.detectedMode, 'NIGHT');
  assert.equal(forcedDay.effectiveMode, 'DAY');
  assert.equal(forcedDay.settings.mode, 'DAY');
});

test('EuclideanDistTracker maintains IDs within distance threshold and increments life', () => {
  const tracker = new EuclideanDistTracker();

  const f1 = tracker.update([{ x: 100, y: 100, w: 40, h: 60 }]);
  assert.equal(f1.length, 1);
  assert.equal(f1[0].id, 0);
  assert.equal(f1[0].life, 1);

  // Move by 15px (within 50px threshold) -> same ID, life = 2
  const f2 = tracker.update([{ x: 100, y: 115, w: 40, h: 60 }]);
  assert.equal(f2[0].id, 0);
  assert.equal(f2[0].life, 2);

  // Add second distant object -> new ID 1, original becomes life = 3
  const f3 = tracker.update([
    { x: 102, y: 130, w: 40, h: 60 },
    { x: 320, y: 80, w: 40, h: 60 },
  ]);
  assert.equal(f3.length, 2);
  assert.equal(f3[0].id, 0);
  assert.equal(f3[0].life, 3);
  assert.equal(f3[1].id, 1);
  assert.equal(f3[1].life, 1);
});

test('VehicleCounter counts tracked objects once when life >= 3 and centroid crosses lineY', () => {
  const counter = new VehicleCounter();
  const roiY1 = 180;
  const lineY = 432;

  // Frame 1: life 1, already below line -> must NOT count
  const r1 = counter.evaluate(
    [{ x: 200, y: 270, w: 50, h: 60, id: 0, life: 1 }],
    roiY1,
    lineY,
    1,
    'DAY',
  );
  assert.equal(r1.vehicleCount, 0);
  assert.equal(r1.lineCrossed, false);

  // Frame 3: life 3, above line (cy = 180 + 180 + 30 = 390 < 432) -> must NOT count
  const r2 = counter.evaluate(
    [{ x: 200, y: 180, w: 50, h: 60, id: 0, life: 3 }],
    roiY1,
    lineY,
    3,
    'DAY',
  );
  assert.equal(r2.vehicleCount, 0);

  // Frame 4: life 4, below line (cy = 180 + 240 + 30 = 450 > 432) -> COUNTS!
  const r3 = counter.evaluate(
    [{ x: 200, y: 240, w: 50, h: 60, id: 0, life: 4 }],
    roiY1,
    lineY,
    4,
    'DAY',
  );
  assert.equal(r3.vehicleCount, 1);
  assert.equal(r3.lineCrossed, true);
  assert.equal(r3.newlyCounted.length, 1);
  assert.equal(r3.boxes[0].counted, true);

  // Frame 5: same ID still below line -> must NOT double-count
  const r4 = counter.evaluate(
    [{ x: 200, y: 270, w: 50, h: 60, id: 0, life: 5 }],
    roiY1,
    lineY,
    5,
    'DAY',
  );
  assert.equal(r4.vehicleCount, 1);
  assert.equal(r4.lineCrossed, false);
});

test('BackgroundSubtractorDetector segments moving vehicle inside ROI and ignores static background', () => {
  const detector = new BackgroundSubtractorDetector();
  const w = 160;
  const h = 90;

  // Train background on 4 static dark frames
  const staticBg = makeSolidRgba(w, h, 24, 28, 36);
  for (let i = 0; i < 4; i++) {
    const out = detector.detect(staticBg, w, h, NIGHT_SETTINGS, 1280, 720);
    assert.equal(out.detections.length, 0);
  }

  // Introduce a bright vehicle inside ROI (NIGHT roiStart=0.35 -> y=31, roiEnd=0.85 -> y=76)
  const frameWithCar = makeSolidRgba(w, h, 24, 28, 36);
  drawRectRgba(frameWithCar, w, h, 60, 42, 16, 20, 235, 235, 220);

  const detected = detector.detect(frameWithCar, w, h, NIGHT_SETTINGS, 1280, 720);
  assert.equal(detected.detections.length, 1);
  assert.ok(detected.detections[0].w > 50);
  assert.ok(detected.detections[0].h > 50);
});

test('MotionDensityEstimator returns 0 for static frames and positive rolling mean for motion', () => {
  const estimator = new MotionDensityEstimator(10);
  const w = 80;
  const h = 40;
  const frameA = new Uint8Array(w * h).fill(30);

  // Identical frames produce 0 density
  estimator.update(frameA, w, h);
  const staticMetrics = estimator.update(frameA, w, h);
  assert.equal(staticMetrics.current, 0);
  assert.equal(staticMetrics.average, 0);

  // Shift a bright block across 12 frames -> positive motion & history capped at 10
  let lastAvg = 0;
  let lastLen = 0;
  for (let step = 0; step < 12; step++) {
    const frame = new Uint8Array(w * h).fill(30);
    const startX = 10 + step * 3;
    for (let y = 10; y < 26; y++) {
      for (let x = startX; x < startX + 14; x++) {
        frame[y * w + x] = 220;
      }
    }
    const res = estimator.update(frame, w, h);
    lastAvg = res.average;
    lastLen = res.history.length;
  }

  assert.ok(lastAvg > 0);
  assert.equal(lastLen, 10);
});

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


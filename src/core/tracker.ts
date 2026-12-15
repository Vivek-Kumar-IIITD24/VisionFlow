import {
  FORBIDDEN_ASSIGNMENT_COST,
  solveHungarianAssignment,
} from './hungarian';
import {
  UNKNOWN_VEHICLE_CLASS,
  type VehicleClassName,
} from './detection/cocoClasses';
import type { DetectionMethod } from './detection/VehicleDetector';

export {
  VehicleCounter,
  signedDistanceFromLine,
  getDirectionLabel,
  type CountingLineConfig,
  type CountingLineOrientation,
  type CrossingPolarity,
  type CrossingDirectionLabel,
  type CountedVehicleEvent,
  type CountEvaluationResult,
  type TrackedBox,
} from './vehicleCounter';

export interface DetectionRect {
  x: number;
  y: number;
  w: number;
  h: number;
  area?: number;
  classId?: number;
  className?: VehicleClassName;
  confidence?: number;
  source?: DetectionMethod;
}

export type TrackLifecycleState = 'tentative' | 'confirmed';

export interface MotionState {
  cx: number;
  cy: number;
  vx: number;
  vy: number;
  w: number;
  h: number;
}

/**
 * Modular motion predictor interface so a full state-covariance Kalman filter
 * can later replace ConstantVelocityPredictor without changing tracker logic.
 */
export interface TrackMotionPredictor {
  init(rect: DetectionRect): MotionState;
  predict(state: MotionState): MotionState;
  update(predicted: MotionState, measurement: DetectionRect): MotionState;
}

/**
 * Constant-velocity linear motion predictor with damped velocity smoothing.
 * Note: This is an explicit alpha-beta / exponential-velocity linear predictor,
 * NOT a full covariance Kalman filter.
 */
export class ConstantVelocityPredictor implements TrackMotionPredictor {
  private readonly velocitySmoothing: number;
  private readonly sizeSmoothing: number;
  private readonly coastDamping: number;

  constructor(
    velocitySmoothing = 0.55,
    sizeSmoothing = 0.4,
    coastDamping = 0.92,
  ) {
    this.velocitySmoothing = velocitySmoothing;
    this.sizeSmoothing = sizeSmoothing;
    this.coastDamping = coastDamping;
  }

  public init(rect: DetectionRect): MotionState {
    return {
      cx: rect.x + rect.w / 2,
      cy: rect.y + rect.h / 2,
      vx: 0,
      vy: 0,
      w: rect.w,
      h: rect.h,
    };
  }

  public predict(state: MotionState): MotionState {
    return {
      cx: state.cx + state.vx,
      cy: state.cy + state.vy,
      vx: state.vx * this.coastDamping,
      vy: state.vy * this.coastDamping,
      w: state.w,
      h: state.h,
    };
  }

  public update(
    previous: MotionState,
    measurement: DetectionRect,
  ): MotionState {
    const measCx = measurement.x + measurement.w / 2;
    const measCy = measurement.y + measurement.h / 2;
    const instantVx = measCx - previous.cx;
    const instantVy = measCy - previous.cy;

    const a = this.velocitySmoothing;
    const s = this.sizeSmoothing;

    return {
      cx: measCx,
      cy: measCy,
      vx: previous.vx * (1 - a) + instantVx * a,
      vy: previous.vy * (1 - a) + instantVy * a,
      w: previous.w * (1 - s) + measurement.w * s,
      h: previous.h * (1 - s) + measurement.h * s,
    };
  }
}

export interface TrackRecord {
  id: number;
  bbox: DetectionRect;
  predictedBbox: DetectionRect;
  motion: MotionState;
  state: TrackLifecycleState;
  age: number;
  hits: number;
  missedFrames: number;
  trail: Array<[number, number]>;
  /** Stable track-level class derived from confidence-weighted voting history. */
  className: VehicleClassName;
  classId?: number;
  /** Latest real model confidence score (undefined for Classical CV). */
  confidence?: number;
  source: DetectionMethod;
  /** Confidence-weighted exponentially decayed class score accumulator. */
  classScoreTotals: Map<VehicleClassName, number>;
  classIdByName: Map<VehicleClassName, number>;
}

export interface TrackerOutputTrack {
  x: number;
  y: number;
  w: number;
  h: number;
  id: number;
  life: number;
  hits: number;
  age: number;
  missedFrames: number;
  confirmed: boolean;
  state: TrackLifecycleState;
  vx: number;
  vy: number;
  classId?: number;
  className: VehicleClassName;
  confidence?: number;
  source: DetectionMethod;
}

export interface MultiObjectTrackerOptions {
  /** Maximum centroid distance (px) allowed when IoU is below minIoU. */
  maxDistance?: number;
  /** Minimum IoU required for an overlap-based match when distance is large. */
  minIoU?: number;
  /** Consecutive matched frames required before a track is confirmed. */
  minHitsToConfirm?: number;
  /** Maximum consecutive missed frames before a confirmed track is deleted. */
  maxMissedFrames?: number;
  /** Maximum consecutive missed frames before an unconfirmed tentative track is deleted. */
  maxTentativeMissedFrames?: number;
  /** Weight of (1 - IoU) term in Hungarian association cost (0..1). */
  iouWeight?: number;
  /** Maximum trajectory points kept per track. */
  maxTrailLength?: number;
  /** Decay factor applied to accumulated class votes each matched frame (0..1). */
  classVoteDecay?: number;
  /** Optional custom motion predictor (e.g. future Kalman filter). */
  predictor?: TrackMotionPredictor;
}

/**
 * Computes Intersection-over-Union (IoU) between two axis-aligned boxes in [0, 1].
 */
export function computeIoU(a: DetectionRect, b: DetectionRect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);

  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;

  const areaA = Math.max(0, a.w) * Math.max(0, a.h);
  const areaB = Math.max(0, b.w) * Math.max(0, b.h);
  const unionArea = areaA + areaB - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

function stateToBbox(s: MotionState): DetectionRect {
  return {
    x: s.cx - s.w / 2,
    y: s.cy - s.h / 2,
    w: s.w,
    h: s.h,
  };
}

/**
 * Multi-object tracker using constant-velocity prediction, combined IoU and
 * Euclidean distance cost gating, global 1-to-1 Hungarian assignment, track
 * lifecycle management, and confidence-weighted track-level class stability.
 *
 * Shared by both Classical CV and YOLOX detection pipelines.
 */
export class MultiObjectTracker {
  public readonly registry: Map<number, TrackRecord> = new Map();
  public trails: Map<number, Array<[number, number]>> = new Map();
  public nextId = 0;

  private readonly predictor: TrackMotionPredictor;
  private maxDistance: number;
  private readonly minIoU: number;
  private minHitsToConfirm: number;
  private readonly maxMissedFrames: number;
  private readonly maxTentativeMissedFrames: number;
  private readonly iouWeight: number;
  private readonly maxTrailLength: number;
  private readonly classVoteDecay: number;

  constructor(options: MultiObjectTrackerOptions = {}) {
    this.maxDistance = options.maxDistance ?? 60;
    this.minIoU = options.minIoU ?? 0.15;
    this.minHitsToConfirm = options.minHitsToConfirm ?? 3;
    this.maxMissedFrames = options.maxMissedFrames ?? 8;
    this.maxTentativeMissedFrames = options.maxTentativeMissedFrames ?? 2;
    this.iouWeight = options.iouWeight ?? 0.45;
    this.maxTrailLength = options.maxTrailLength ?? 24;
    this.classVoteDecay = options.classVoteDecay ?? 0.9;
    this.predictor = options.predictor ?? new ConstantVelocityPredictor();
  }

  public setMinHitsToConfirm(minHits: number): void {
    this.minHitsToConfirm = Math.max(1, Math.min(10, Math.round(minHits)));
  }

  public reset(): void {
    this.registry.clear();
    this.trails.clear();
    this.nextId = 0;
  }

  /**
   * Returns all currently live track IDs in the registry (including temporarily
   * coasting/occluded tracks that have not yet exceeded maxMissedFrames).
   */
  public getActiveTrackIds(): Set<number> {
    return new Set(this.registry.keys());
  }

  private applyClassObservation(track: TrackRecord, det: DetectionRect): void {
    const obsSource: DetectionMethod = det.source ?? track.source ?? 'classical';
    const obsClass: VehicleClassName = det.className ?? UNKNOWN_VEHICLE_CLASS;
    track.source = obsSource;

    if (obsSource === 'classical' || obsClass === UNKNOWN_VEHICLE_CLASS) {
      if (track.classScoreTotals.size === 0) {
        track.className = UNKNOWN_VEHICLE_CLASS;
        track.classId = undefined;
        track.confidence = undefined;
      }
      return;
    }

    // Decay prior accumulated class weights slightly so tracks stay stable yet adaptable
    for (const [cls, score] of track.classScoreTotals.entries()) {
      track.classScoreTotals.set(cls, score * this.classVoteDecay);
    }

    const weight =
      typeof det.confidence === 'number' && Number.isFinite(det.confidence)
        ? Math.max(0.05, Math.min(1, det.confidence))
        : 0.5;

    const prevWeight = track.classScoreTotals.get(obsClass) ?? 0;
    track.classScoreTotals.set(obsClass, prevWeight + weight);
    if (det.classId !== undefined) {
      track.classIdByName.set(obsClass, det.classId);
    }

    // Derive stable track-level class from highest accumulated confidence weight
    let winningClass: VehicleClassName = obsClass;
    let winningScore = -1;
    for (const [cls, score] of track.classScoreTotals.entries()) {
      if (score > winningScore) {
        winningScore = score;
        winningClass = cls;
      }
    }

    track.className = winningClass;
    track.classId = track.classIdByName.get(winningClass);
    track.confidence =
      typeof det.confidence === 'number' && Number.isFinite(det.confidence)
        ? det.confidence
        : track.confidence;
  }

  public update(
    detections: DetectionRect[],
    maxDistanceOverride?: number,
  ): TrackerOutputTrack[] {
    const maxDist = Math.max(10, maxDistanceOverride ?? this.maxDistance);
    this.maxDistance = maxDist;

    const existingTracks = Array.from(this.registry.values());

    // 1. Predict next state & bounding box for every existing track
    const predictedStates: MotionState[] = existingTracks.map((track) => {
      const predicted = this.predictor.predict(track.motion);
      track.predictedBbox = stateToBbox(predicted);
      return predicted;
    });

    // 2. Build combined IoU + normalized Euclidean distance cost matrix
    const distWeight = 1 - this.iouWeight;
    const costMatrix: number[][] = existingTracks.map((track, rIdx) => {
      const pred = predictedStates[rIdx];
      const predBox = track.predictedBbox;
      const coastBoost = 1 + Math.min(track.missedFrames, 3) * 0.25;
      const effectiveMaxDist = maxDist * coastBoost;

      return detections.map((det) => {
        const detCx = det.x + det.w / 2;
        const detCy = det.y + det.h / 2;
        const dist = Math.hypot(detCx - pred.cx, detCy - pred.cy);
        const iou = computeIoU(predBox, det);

        if (dist > effectiveMaxDist && iou < this.minIoU) {
          return FORBIDDEN_ASSIGNMENT_COST;
        }

        const normDist = Math.min(1.5, dist / effectiveMaxDist);
        return this.iouWeight * (1 - iou) + distWeight * normDist;
      });
    });

    // 3. Global 1-to-1 optimal assignment via Hungarian algorithm
    const assignment = solveHungarianAssignment(
      costMatrix,
      FORBIDDEN_ASSIGNMENT_COST * 0.5,
      detections.length,
    );

    // 4. Update matched tracks
    for (const match of assignment.matches) {
      const track = existingTracks[match.row];
      const det = detections[match.col];

      const updatedMotion = this.predictor.update(track.motion, det);
      track.motion = updatedMotion;
      track.bbox = { x: det.x, y: det.y, w: det.w, h: det.h, area: det.area };
      track.age += 1;
      track.hits += 1;
      track.missedFrames = 0;

      this.applyClassObservation(track, det);

      if (track.hits >= this.minHitsToConfirm) {
        track.state = 'confirmed';
      }

      track.trail.push([Math.round(updatedMotion.cx), Math.round(updatedMotion.cy)]);
      if (track.trail.length > this.maxTrailLength) {
        track.trail.shift();
      }
      this.trails.set(track.id, track.trail);
    }

    // 5. Coast unmatched tracks and delete expired ones
    for (const rowIdx of assignment.unmatchedRows) {
      const track = existingTracks[rowIdx];
      const pred = predictedStates[rowIdx];
      track.motion = pred;
      track.bbox = track.predictedBbox;
      track.age += 1;
      track.missedFrames += 1;

      const limit =
        track.state === 'confirmed'
          ? this.maxMissedFrames
          : this.maxTentativeMissedFrames;

      if (track.missedFrames > limit) {
        this.registry.delete(track.id);
        this.trails.delete(track.id);
      }
    }

    // 6. Register unmatched detections as new tentative tracks with strictly monotonic IDs
    for (const colIdx of assignment.unmatchedCols) {
      const det = detections[colIdx];
      const id = this.nextId;
      this.nextId += 1;

      const motion = this.predictor.init(det);
      const initialTrail: Array<[number, number]> = [
        [Math.round(motion.cx), Math.round(motion.cy)],
      ];
      const initialState: TrackLifecycleState =
        this.minHitsToConfirm <= 1 ? 'confirmed' : 'tentative';

      const source: DetectionMethod = det.source ?? 'classical';
      const className: VehicleClassName = det.className ?? UNKNOWN_VEHICLE_CLASS;

      const record: TrackRecord = {
        id,
        bbox: { x: det.x, y: det.y, w: det.w, h: det.h, area: det.area },
        predictedBbox: { x: det.x, y: det.y, w: det.w, h: det.h },
        motion,
        state: initialState,
        age: 1,
        hits: 1,
        missedFrames: 0,
        trail: initialTrail,
        className,
        classId: det.classId,
        confidence: det.confidence,
        source,
        classScoreTotals: new Map(),
        classIdByName: new Map(),
      };
      this.applyClassObservation(record, det);

      this.registry.set(id, record);
      this.trails.set(id, initialTrail);
    }

    // 7. Emit tracks observed on this frame
    const output: TrackerOutputTrack[] = [];
    for (const track of this.registry.values()) {
      if (track.missedFrames === 0) {
        output.push({
          x: Math.round(track.bbox.x),
          y: Math.round(track.bbox.y),
          w: Math.round(track.bbox.w),
          h: Math.round(track.bbox.h),
          id: track.id,
          life: track.hits,
          hits: track.hits,
          age: track.age,
          missedFrames: track.missedFrames,
          confirmed: track.state === 'confirmed',
          state: track.state,
          vx: track.motion.vx,
          vy: track.motion.vy,
          classId: track.classId,
          className: track.className,
          confidence: track.confidence,
          source: track.source,
        });
      }
    }

    return output;
  }
}

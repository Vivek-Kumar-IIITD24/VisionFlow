import {
  FORBIDDEN_ASSIGNMENT_COST,
  solveHungarianAssignment,
} from './hungarian';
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
 * Euclidean distance cost gating, global 1-to-1 Hungarian assignment, and a
 * full tentative -> confirmed -> deleted track lifecycle registry.
 */
export class MultiObjectTracker {
  public readonly registry: Map<number, TrackRecord> = new Map();
  public trails: Map<number, Array<[number, number]>> = new Map();
  public nextId = 0;

  private readonly predictor: TrackMotionPredictor;
  private maxDistance: number;
  private readonly minIoU: number;
  private readonly minHitsToConfirm: number;
  private readonly maxMissedFrames: number;
  private readonly maxTentativeMissedFrames: number;
  private readonly iouWeight: number;
  private readonly maxTrailLength: number;

  constructor(options: MultiObjectTrackerOptions = {}) {
    this.maxDistance = options.maxDistance ?? 60;
    this.minIoU = options.minIoU ?? 0.15;
    this.minHitsToConfirm = options.minHitsToConfirm ?? 3;
    this.maxMissedFrames = options.maxMissedFrames ?? 8;
    this.maxTentativeMissedFrames = options.maxTentativeMissedFrames ?? 2;
    this.iouWeight = options.iouWeight ?? 0.45;
    this.maxTrailLength = options.maxTrailLength ?? 24;
    this.predictor = options.predictor ?? new ConstantVelocityPredictor();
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
      // Allow slightly larger search radius when a track is coasting through brief occlusion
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
      };

      this.registry.set(id, record);
      this.trails.set(id, initialTrail);
    }

    // 7. Emit tracks currently observed this frame (plus confirmed tracks coasting <= 1 frame?
    // Emit observed tracks so bounding boxes stay tight on actual vehicles, while registry keeps
    // coasting tracks alive for re-association upon reappearance!)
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
        });
      }
    }

    return output;
  }
}

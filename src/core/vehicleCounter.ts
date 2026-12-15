import type { SceneMode } from './config';
import {
  UNKNOWN_VEHICLE_CLASS,
  createEmptyClassCounts,
  type VehicleClassName,
} from './detection/cocoClasses';
import type { DetectionMethod } from './detection/VehicleDetector';

export type CountingLineOrientation = 'horizontal' | 'vertical';

export type CrossingPolarity = 'negative_to_positive' | 'positive_to_negative';

export type CrossingDirectionLabel = 'down' | 'up' | 'right' | 'left';

export interface CountingLineConfig {
  orientation: CountingLineOrientation;
  /** Pixel coordinate along Y (for horizontal line) or X (for vertical line). */
  position: number;
}

export interface CountableTrack {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  life: number;
  hits?: number;
  confirmed?: boolean;
  missedFrames?: number;
  classId?: number;
  className?: VehicleClassName;
  confidence?: number;
  source?: DetectionMethod;
}

export interface TrackedBox {
  x: number;
  y: number;
  w: number;
  h: number;
  area?: number;
  id: number;
  cx: number;
  cy: number;
  life: number;
  hits: number;
  confirmed: boolean;
  missedFrames: number;
  counted: boolean;
  crossingDirection?: CrossingDirectionLabel;
  classId?: number;
  className: VehicleClassName;
  confidence?: number;
  source: DetectionMethod;
}

export interface CountedVehicleEvent {
  id: number;
  frame: number;
  mode: SceneMode;
  orientation: CountingLineOrientation;
  polarity: CrossingPolarity;
  direction: CrossingDirectionLabel;
  centroidX: number;
  centroidY: number;
  prevCentroidX: number;
  prevCentroidY: number;
  life: number;
  hits: number;
  width: number;
  height: number;
  timestamp: string;
  timestampIso: string;
  classId?: number;
  className: VehicleClassName;
  confidence?: number;
  source: DetectionMethod;
}

export type DirectionalClassCounts = Record<
  CrossingDirectionLabel,
  Record<VehicleClassName, number>
>;

export interface CountEvaluationResult {
  boxes: TrackedBox[];
  newlyCounted: CountedVehicleEvent[];
  vehicleCount: number;
  positiveDirectionCount: number;
  negativeDirectionCount: number;
  classCounts: Record<VehicleClassName, number>;
  directionalClassCounts: DirectionalClassCounts;
  lineCrossed: boolean;
}

interface TrackLineMemory {
  lastX: number;
  lastY: number;
  lastNonZeroSide: -1 | 1 | null;
  initialSide: -1 | 1 | null;
  pendingCrossing: {
    polarity: CrossingPolarity;
    prevX: number;
    prevY: number;
  } | null;
}

function createEmptyDirectionalClassCounts(): DirectionalClassCounts {
  return {
    down: createEmptyClassCounts(),
    up: createEmptyClassCounts(),
    right: createEmptyClassCounts(),
    left: createEmptyClassCounts(),
  };
}

function cloneDirectionalClassCounts(
  src: DirectionalClassCounts,
): DirectionalClassCounts {
  return {
    down: { ...src.down },
    up: { ...src.up },
    right: { ...src.right },
    left: { ...src.left },
  };
}

/**
 * Signed perpendicular distance from a point (cx, cy) to the counting line.
 * - Horizontal line (y = L): positive below the line, negative above.
 * - Vertical line (x = L): positive right of the line, negative left.
 */
export function signedDistanceFromLine(
  cx: number,
  cy: number,
  line: CountingLineConfig,
): number {
  return line.orientation === 'horizontal'
    ? cy - line.position
    : cx - line.position;
}

export function getDirectionLabel(
  orientation: CountingLineOrientation,
  polarity: CrossingPolarity,
): CrossingDirectionLabel {
  if (orientation === 'horizontal') {
    return polarity === 'negative_to_positive' ? 'down' : 'up';
  }
  return polarity === 'negative_to_positive' ? 'right' : 'left';
}

/**
 * Genuine geometric directional & class-wise VehicleCounter.
 *
 * Shared by both Classical CV and YOLOX detectors. Tracks each object's last
 * centroid and non-zero signed side relative to either a horizontal or vertical
 * counting line, counts confirmed tracks only once upon an actual side
 * transition, aggregates cumulative total, directional, and per-class counts,
 * and prunes expired track IDs from all per-track collections.
 */
export class VehicleCounter {
  public countedIds: Set<number> = new Set();
  public countedDirections: Map<number, CrossingDirectionLabel> = new Map();
  public vehicleCount = 0;
  public positiveDirectionCount = 0;
  public negativeDirectionCount = 0;
  public classCounts: Record<VehicleClassName, number> = createEmptyClassCounts();
  public directionalClassCounts: DirectionalClassCounts =
    createEmptyDirectionalClassCounts();

  private trackMemory: Map<number, TrackLineMemory> = new Map();

  public reset(): void {
    this.countedIds.clear();
    this.countedDirections.clear();
    this.trackMemory.clear();
    this.vehicleCount = 0;
    this.positiveDirectionCount = 0;
    this.negativeDirectionCount = 0;
    this.classCounts = createEmptyClassCounts();
    this.directionalClassCounts = createEmptyDirectionalClassCounts();
  }

  /**
   * Removes expired track IDs from all per-track collections (trackMemory,
   * countedIds, and countedDirections) so memory stays bounded over long video
   * streams while strictly preserving cumulative totals (vehicleCount,
   * positiveDirectionCount, negativeDirectionCount, classCounts,
   * directionalClassCounts) and active tracks.
   */
  public pruneExpiredTracks(activeTrackIds: ReadonlySet<number>): number {
    let removed = 0;
    for (const id of this.trackMemory.keys()) {
      if (!activeTrackIds.has(id)) {
        this.trackMemory.delete(id);
        this.countedIds.delete(id);
        this.countedDirections.delete(id);
        removed += 1;
      }
    }
    for (const id of this.countedIds) {
      if (!activeTrackIds.has(id)) {
        this.countedIds.delete(id);
        this.countedDirections.delete(id);
        removed += 1;
      }
    }
    for (const id of this.countedDirections.keys()) {
      if (!activeTrackIds.has(id)) {
        this.countedDirections.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  public getTrackedMemorySize(): number {
    return this.trackMemory.size;
  }

  /**
   * Evaluates tracked objects against the configured counting line.
   *
   * @param tracks Active tracks (in ROI-relative coordinates; pass roiY1=0 for full-frame coords)
   * @param roiY1 Top Y pixel offset to add to track.y to obtain output frame coordinates
   * @param line Counting line orientation and pixel position in output frame coords
   * @param frameIndex Current processed frame index
   * @param mode Current SceneMode ('DAY' | 'NIGHT')
   * @param activeRegistryIds Optional full set of live IDs in the tracker registry
   * @param minHits Minimum matched hits required to confirm a crossing if track.confirmed is unset
   * @param now Optional Date provider for deterministic testing
   */
  public evaluate(
    tracks: CountableTrack[],
    roiY1: number,
    line: CountingLineConfig,
    frameIndex: number,
    mode: SceneMode,
    activeRegistryIds?: ReadonlySet<number>,
    minHits = 3,
    now: Date = new Date(),
  ): CountEvaluationResult {
    const newlyCounted: CountedVehicleEvent[] = [];
    let lineCrossed = false;

    const liveIds =
      activeRegistryIds ?? new Set<number>(tracks.map((t) => t.id));
    this.pruneExpiredTracks(liveIds);

    const boxes: TrackedBox[] = tracks.map((t) => {
      const cx = t.x + t.w / 2;
      const cy = t.y + t.h / 2 + roiY1;
      const hits = t.hits ?? t.life;
      const confirmed = t.confirmed ?? hits >= minHits;
      const missedFrames = t.missedFrames ?? 0;
      const className: VehicleClassName = t.className ?? UNKNOWN_VEHICLE_CLASS;
      const source: DetectionMethod = t.source ?? 'classical';

      const dist = signedDistanceFromLine(cx, cy, line);
      const currSide: -1 | 1 | null = dist < 0 ? -1 : dist > 0 ? 1 : null;

      const mem = this.trackMemory.get(t.id);

      if (!mem) {
        this.trackMemory.set(t.id, {
          lastX: cx,
          lastY: cy,
          lastNonZeroSide: currSide,
          initialSide: currSide,
          pendingCrossing: null,
        });
      } else {
        const prevX = mem.lastX;
        const prevY = mem.lastY;
        const prevSide = mem.lastNonZeroSide;

        if (
          !this.countedIds.has(t.id) &&
          prevSide !== null &&
          currSide !== null &&
          prevSide !== currSide
        ) {
          const polarity: CrossingPolarity =
            prevSide === -1 && currSide === 1
              ? 'negative_to_positive'
              : 'positive_to_negative';

          if (confirmed) {
            this.recordCrossing(
              t,
              cx,
              cy,
              prevX,
              prevY,
              hits,
              frameIndex,
              mode,
              line.orientation,
              polarity,
              className,
              source,
              now,
              newlyCounted,
            );
            lineCrossed = true;
            mem.pendingCrossing = null;
          } else {
            mem.pendingCrossing = { polarity, prevX, prevY };
          }
        } else if (
          !this.countedIds.has(t.id) &&
          mem.pendingCrossing !== null &&
          confirmed
        ) {
          const expectedSide: -1 | 1 =
            mem.pendingCrossing.polarity === 'negative_to_positive' ? 1 : -1;
          if (currSide === expectedSide) {
            this.recordCrossing(
              t,
              cx,
              cy,
              mem.pendingCrossing.prevX,
              mem.pendingCrossing.prevY,
              hits,
              frameIndex,
              mode,
              line.orientation,
              mem.pendingCrossing.polarity,
              className,
              source,
              now,
              newlyCounted,
            );
            lineCrossed = true;
          }
          mem.pendingCrossing = null;
        }

        mem.lastX = cx;
        mem.lastY = cy;
        if (currSide !== null) {
          mem.lastNonZeroSide = currSide;
        }
      }

      return {
        x: t.x,
        y: t.y,
        w: t.w,
        h: t.h,
        id: t.id,
        cx: Math.round(cx),
        cy: Math.round(cy),
        life: t.life,
        hits,
        confirmed,
        missedFrames,
        counted: this.countedIds.has(t.id),
        crossingDirection: this.countedDirections.get(t.id),
        classId: t.classId,
        className,
        confidence: t.confidence,
        source,
      };
    });

    return {
      boxes,
      newlyCounted,
      vehicleCount: this.vehicleCount,
      positiveDirectionCount: this.positiveDirectionCount,
      negativeDirectionCount: this.negativeDirectionCount,
      classCounts: { ...this.classCounts },
      directionalClassCounts: cloneDirectionalClassCounts(
        this.directionalClassCounts,
      ),
      lineCrossed,
    };
  }

  private recordCrossing(
    track: CountableTrack,
    cx: number,
    cy: number,
    prevX: number,
    prevY: number,
    hits: number,
    frameIndex: number,
    mode: SceneMode,
    orientation: CountingLineOrientation,
    polarity: CrossingPolarity,
    className: VehicleClassName,
    source: DetectionMethod,
    now: Date,
    outEvents: CountedVehicleEvent[],
  ): void {
    const direction = getDirectionLabel(orientation, polarity);
    this.countedIds.add(track.id);
    this.countedDirections.set(track.id, direction);
    this.vehicleCount += 1;
    this.classCounts[className] = (this.classCounts[className] ?? 0) + 1;
    this.directionalClassCounts[direction][className] =
      (this.directionalClassCounts[direction][className] ?? 0) + 1;

    if (polarity === 'negative_to_positive') {
      this.positiveDirectionCount += 1;
    } else {
      this.negativeDirectionCount += 1;
    }

    outEvents.push({
      id: track.id,
      frame: frameIndex,
      mode,
      orientation,
      polarity,
      direction,
      centroidX: Math.round(cx),
      centroidY: Math.round(cy),
      prevCentroidX: Math.round(prevX),
      prevCentroidY: Math.round(prevY),
      life: track.life,
      hits,
      width: Math.round(track.w),
      height: Math.round(track.h),
      timestamp: now.toTimeString().slice(0, 8),
      timestampIso: now.toISOString(),
      classId: track.classId,
      className,
      confidence: track.confidence,
      source,
    });
  }
}

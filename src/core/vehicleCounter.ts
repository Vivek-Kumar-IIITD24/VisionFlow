import type { SceneMode } from './config';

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
}

export interface CountEvaluationResult {
  boxes: TrackedBox[];
  newlyCounted: CountedVehicleEvent[];
  vehicleCount: number;
  positiveDirectionCount: number;
  negativeDirectionCount: number;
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
 * Genuine geometric line-crossing VehicleCounter.
 *
 * Unlike threshold-below-line counting, this counter tracks each object's last
 * centroid and non-zero signed side relative to either a horizontal or vertical
 * counting line. An event is emitted only when a confirmed track genuinely
 * transitions from one side of the line to the other, supporting both crossing
 * directions while ignoring objects that first appear beyond the line and
 * preventing duplicate counts per track ID.
 */
export class VehicleCounter {
  public countedIds: Set<number> = new Set();
  public countedDirections: Map<number, CrossingDirectionLabel> = new Map();
  public vehicleCount = 0;
  public positiveDirectionCount = 0;
  public negativeDirectionCount = 0;

  private trackMemory: Map<number, TrackLineMemory> = new Map();

  public reset(): void {
    this.countedIds.clear();
    this.countedDirections.clear();
    this.trackMemory.clear();
    this.vehicleCount = 0;
    this.positiveDirectionCount = 0;
    this.negativeDirectionCount = 0;
  }

  /**
   * Removes expired track IDs from all per-track collections (trackMemory,
   * countedIds, and countedDirections) so memory stays bounded over long video
   * streams while strictly preserving cumulative totals (vehicleCount,
   * positiveDirectionCount, negativeDirectionCount) and active tracks.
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
   * @param tracks Active tracks (in ROI-relative coordinates)
   * @param roiY1 Top Y pixel offset of the ROI in output frame coordinates
   * @param line Counting line orientation and pixel position in output frame coords
   * @param frameIndex Current processed frame index
   * @param mode Current SceneMode ('DAY' | 'NIGHT')
   * @param activeRegistryIds Optional full set of live IDs in the tracker registry
   *   (including temporarily occluded tracks) for safe expiration pruning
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

      const dist = signedDistanceFromLine(cx, cy, line);
      const currSide: -1 | 1 | null = dist < 0 ? -1 : dist > 0 ? 1 : null;

      const mem = this.trackMemory.get(t.id);

      if (!mem) {
        // First time seeing this track: record initial side and position only.
        // Objects spawning beyond the line are NEVER counted on first appearance.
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

        // Detect an actual sign transition from one side of the line to the other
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
              now,
              newlyCounted,
            );
            lineCrossed = true;
            mem.pendingCrossing = null;
          } else {
            // Track crossed while still tentative; hold pending until confirmed on the opposite side
            mem.pendingCrossing = { polarity, prevX, prevY };
          }
        } else if (
          !this.countedIds.has(t.id) &&
          mem.pendingCrossing !== null &&
          confirmed
        ) {
          // Confirm a previously detected genuine crossing if track remained on the new side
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
      };
    });

    return {
      boxes,
      newlyCounted,
      vehicleCount: this.vehicleCount,
      positiveDirectionCount: this.positiveDirectionCount,
      negativeDirectionCount: this.negativeDirectionCount,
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
    now: Date,
    outEvents: CountedVehicleEvent[],
  ): void {
    const direction = getDirectionLabel(orientation, polarity);
    this.countedIds.add(track.id);
    this.countedDirections.set(track.id, direction);
    this.vehicleCount += 1;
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
    });
  }
}

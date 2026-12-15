import type { SceneMode } from './config';

export interface DetectionRect {
  x: number;
  y: number;
  w: number;
  h: number;
  area?: number;
}

export interface TrackedBox extends DetectionRect {
  id: number;
  cx: number;
  cy: number;
  life: number;
  counted: boolean;
}

export interface CountedVehicleEvent {
  id: number;
  frame: number;
  mode: SceneMode;
  centroidY: number;
  life: number;
  width: number;
  height: number;
  timestamp: string;
}

export interface CountEvaluationResult {
  boxes: TrackedBox[];
  newlyCounted: CountedVehicleEvent[];
  vehicleCount: number;
  lineCrossed: boolean;
}

/**
 * Exact TypeScript port of VisionFlow's core/tracker.py EuclideanDistTracker.
 * Assigns persistent numeric IDs to bounding boxes across consecutive frames
 * using centroid Euclidean distance matching and tracks object frame lifetime.
 */
export class EuclideanDistTracker {
  public centerPoints: Map<number, [number, number]> = new Map();
  public objectLife: Map<number, number> = new Map();
  public trails: Map<number, Array<[number, number]>> = new Map();
  public idCount = 0;

  public reset(): void {
    this.centerPoints.clear();
    this.objectLife.clear();
    this.trails.clear();
    this.idCount = 0;
  }

  public update(
    objectsRect: DetectionRect[],
    maxDistance = 50,
  ): Array<{ x: number; y: number; w: number; h: number; id: number; life: number }> {
    const objectsBbsIds: Array<{
      x: number;
      y: number;
      w: number;
      h: number;
      id: number;
      life: number;
    }> = [];
    const newCenterPoints = new Map<number, [number, number]>();
    const newObjectLife = new Map<number, number>();
    const newTrails = new Map<number, Array<[number, number]>>();
    const matchedIds = new Set<number>();

    for (const rect of objectsRect) {
      const { x, y, w, h } = rect;
      const cx = Math.floor(x + w / 2);
      const cy = Math.floor(y + h / 2);

      let matchedId: number | null = null;
      let bestDist = maxDistance;

      for (const [objId, pt] of this.centerPoints.entries()) {
        if (matchedIds.has(objId)) continue;
        const dist = Math.hypot(cx - pt[0], cy - pt[1]);
        if (dist < bestDist) {
          bestDist = dist;
          matchedId = objId;
        }
      }

      if (matchedId !== null) {
        matchedIds.add(matchedId);
        newCenterPoints.set(matchedId, [cx, cy]);
        const currentLife = (this.objectLife.get(matchedId) ?? 0) + 1;
        newObjectLife.set(matchedId, currentLife);
        const prevTrail = this.trails.get(matchedId) ?? [];
        const updatedTrail: Array<[number, number]> = [...prevTrail, [cx, cy]];
        if (updatedTrail.length > 16) updatedTrail.shift();
        newTrails.set(matchedId, updatedTrail);
        objectsBbsIds.push({ x, y, w, h, id: matchedId, life: currentLife });
      } else {
        const assignedId = this.idCount;
        newCenterPoints.set(assignedId, [cx, cy]);
        newObjectLife.set(assignedId, 1);
        newTrails.set(assignedId, [[cx, cy]]);
        objectsBbsIds.push({ x, y, w, h, id: assignedId, life: 1 });
        this.idCount += 1;
      }
    }

    this.centerPoints = newCenterPoints;
    this.objectLife = newObjectLife;
    this.trails = newTrails;
    return objectsBbsIds;
  }
}

/**
 * Evaluates tracked objects against the horizontal counting line using the
 * exact rule from main.py: life >= 3, not previously counted, and cy > lineY.
 */
export class VehicleCounter {
  public countedIds: Set<number> = new Set();
  public vehicleCount = 0;

  public reset(): void {
    this.countedIds.clear();
    this.vehicleCount = 0;
  }

  public evaluate(
    rawBoxes: Array<{ x: number; y: number; w: number; h: number; id: number; life: number }>,
    roiY1: number,
    lineY: number,
    frameIndex: number,
    mode: SceneMode,
    minLife = 3,
  ): CountEvaluationResult {
    const newlyCounted: CountedVehicleEvent[] = [];
    let lineCrossed = false;

    const boxes: TrackedBox[] = rawBoxes.map((b) => {
      const cx = Math.floor(b.x + b.w / 2);
      const cy = Math.floor(b.y + b.h / 2) + roiY1;

      if (!this.countedIds.has(b.id) && b.life >= minLife && cy > lineY) {
        this.vehicleCount += 1;
        this.countedIds.add(b.id);
        lineCrossed = true;
        const now = new Date();
        const timestamp = now.toTimeString().slice(0, 8);
        newlyCounted.push({
          id: b.id,
          frame: frameIndex,
          mode,
          centroidY: cy,
          life: b.life,
          width: Math.round(b.w),
          height: Math.round(b.h),
          timestamp,
        });
      }

      return {
        x: b.x,
        y: b.y,
        w: b.w,
        h: b.h,
        id: b.id,
        cx,
        cy,
        life: b.life,
        counted: this.countedIds.has(b.id),
      };
    });

    return {
      boxes,
      newlyCounted,
      vehicleCount: this.vehicleCount,
      lineCrossed,
    };
  }
}

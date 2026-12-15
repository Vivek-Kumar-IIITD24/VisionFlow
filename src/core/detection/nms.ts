export interface NmsCandidate {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  classId: number;
  confidence: number;
}

/**
 * Computes Intersection-over-Union between two [x1, y1, x2, y2] boxes.
 */
export function computeBoxIoUXyxy(a: NmsCandidate, b: NmsCandidate): number {
  const interX1 = Math.max(a.x1, b.x1);
  const interY1 = Math.max(a.y1, b.y1);
  const interX2 = Math.min(a.x2, b.x2);
  const interY2 = Math.min(a.y2, b.y2);

  const interW = Math.max(0, interX2 - interX1);
  const interH = Math.max(0, interY2 - interY1);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;

  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  const unionArea = areaA + areaB - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

/**
 * Class-aware Non-Maximum Suppression (NMS).
 * Suppresses overlapping detections belonging to the same classId whose
 * IoU exceeds iouThreshold while retaining higher-confidence detections and
 * capping total output count at maxDetections.
 */
export function applyClassAwareNms<T extends NmsCandidate>(
  candidates: readonly T[],
  iouThreshold: number,
  maxDetections: number,
): T[] {
  if (candidates.length === 0 || maxDetections <= 0) return [];

  const sorted = [...candidates].sort((a, b) => b.confidence - a.confidence);
  const suppressed = new Uint8Array(sorted.length);
  const kept: T[] = [];

  for (let i = 0; i < sorted.length; i++) {
    if (suppressed[i] === 1) continue;
    const current = sorted[i];
    kept.push(current);
    if (kept.length >= maxDetections) break;

    for (let j = i + 1; j < sorted.length; j++) {
      if (suppressed[j] === 1) continue;
      if (sorted[j].classId !== current.classId) continue;
      if (computeBoxIoUXyxy(current, sorted[j]) > iouThreshold) {
        suppressed[j] = 1;
      }
    }
  }

  return kept;
}

import {
  getVehicleClassLabel,
  type SemanticVehicleClass,
} from './cocoClasses';
import type { ModelPostprocessingSpec } from './modelManifest';
import { applyClassAwareNms, type NmsCandidate } from './nms';
import type { PreprocessOutput } from './preprocessing';
import type { VehicleDetection } from './VehicleDetector';

export interface YoloxGridTable {
  inputWidth: number;
  inputHeight: number;
  totalAnchors: number;
  gridX: Float32Array;
  gridY: Float32Array;
  strides: Float32Array;
}

const gridCache = new Map<string, YoloxGridTable>();

/**
 * Generates and caches YOLOX multi-scale anchor grids matching Megvii's
 * `demo_postprocess` for strides [8, 16, 32].
 */
export function getYoloxGridTable(
  inputWidth: number,
  inputHeight: number,
  strides: readonly number[] = [8, 16, 32],
): YoloxGridTable {
  const key = `${inputWidth}x${inputHeight}:${strides.join(',')}`;
  const cached = gridCache.get(key);
  if (cached) return cached;

  let totalAnchors = 0;
  for (const s of strides) {
    if (s <= 0 || inputWidth % s !== 0 || inputHeight % s !== 0) {
      throw new Error(
        `Invalid YOLOX input size ${inputWidth}x${inputHeight} for stride ${s}.`,
      );
    }
    totalAnchors += (inputWidth / s) * (inputHeight / s);
  }

  const gridX = new Float32Array(totalAnchors);
  const gridY = new Float32Array(totalAnchors);
  const expandedStrides = new Float32Array(totalAnchors);

  let idx = 0;
  for (const stride of strides) {
    const gridW = inputWidth / stride;
    const gridH = inputHeight / stride;
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        gridX[idx] = x;
        gridY[idx] = y;
        expandedStrides[idx] = stride;
        idx += 1;
      }
    }
  }

  const table: YoloxGridTable = {
    inputWidth,
    inputHeight,
    totalAnchors,
    gridX,
    gridY,
    strides: expandedStrides,
  };
  gridCache.set(key, table);
  return table;
}

export interface DecodeYoloxOptions {
  confidenceThreshold: number;
  nmsIouThreshold: number;
  maxDetections: number;
  allowedClassIds: readonly number[];
  /** Optional ROI vertical filter in source video pixels [roiY1, roiY2]. */
  roiBounds?: { y1: number; y2: number };
}

interface RawVehicleCandidate extends NmsCandidate {
  className: SemanticVehicleClass;
}

/**
 * Decodes raw YOLOX ONNX output tensor `[1, numAnchors, 85]` into source-space
 * `VehicleDetection[]`:
 *  1. Validates output tensor shape and buffer length.
 *  2. Applies Megvii YOLOX grid & stride decoding when `decodedInGraph === false`:
 *       cx = (tx + gridX) * stride, cy = (ty + gridY) * stride
 *       w  = exp(tw) * stride,      h  = exp(th) * stride
 *  3. Computes real class score = objectness * classProbability for allowed
 *     COCO vehicle classes (Bicycle, Car, Motorcycle, Bus, Truck).
 *  4. Maps coordinates back to source video space and clips to valid bounds.
 *  5. Applies class-aware NMS and optional ROI centroid filtering.
 */
export function decodeYoloxOutput(
  outputData: Float32Array,
  outputDims: readonly number[],
  preprocess: PreprocessOutput,
  postSpec: ModelPostprocessingSpec,
  options: DecodeYoloxOptions,
): VehicleDetection[] {
  if (outputDims.length !== 3) {
    throw new Error(
      `Invalid YOLOX output tensor rank ${outputDims.length}; expected [1, anchors, 85].`,
    );
  }

  const [batch, numAnchors, numAttrs] = outputDims;
  const expectedAttrs = 5 + postSpec.numClasses;
  if (batch !== 1 || numAttrs !== expectedAttrs || numAnchors <= 0) {
    throw new Error(
      `Invalid YOLOX output shape [${outputDims.join(', ')}]; expected [1, N, ${expectedAttrs}].`,
    );
  }
  if (outputData.length < numAnchors * numAttrs) {
    throw new Error(
      `Truncated YOLOX output buffer: got ${outputData.length} floats, expected ${numAnchors * numAttrs}.`,
    );
  }

  const grid = postSpec.decodedInGraph
    ? null
    : getYoloxGridTable(
        preprocess.inputWidth,
        preprocess.inputHeight,
        postSpec.strides,
      );

  if (grid && grid.totalAnchors !== numAnchors) {
    throw new Error(
      `YOLOX output anchor count (${numAnchors}) does not match grid size (${grid.totalAnchors}) for ${preprocess.inputWidth}x${preprocess.inputHeight}.`,
    );
  }

  // Pre-filter allowed COCO class IDs to valid vehicle indices
  const validAllowed: Array<{ id: number; label: SemanticVehicleClass }> = [];
  for (const cid of options.allowedClassIds) {
    const label = getVehicleClassLabel(cid);
    if (label && cid >= 0 && cid < postSpec.numClasses) {
      validAllowed.push({ id: cid, label });
    }
  }
  if (validAllowed.length === 0) return [];

  const confThresh = Math.max(0.01, Math.min(0.99, options.confidenceThreshold));
  const invRatio = preprocess.ratio > 0 ? 1 / preprocess.ratio : 1;
  const padX = preprocess.padX;
  const padY = preprocess.padY;
  const srcW = preprocess.sourceWidth;
  const srcH = preprocess.sourceHeight;
  const roiBounds = options.roiBounds;

  const candidates: RawVehicleCandidate[] = [];

  for (let i = 0; i < numAnchors; i++) {
    const offset = i * numAttrs;
    const objConf = outputData[offset + 4];
    if (!Number.isFinite(objConf) || objConf < confThresh) continue;

    // Pick highest-scoring allowed COCO vehicle class for this anchor
    let bestScore = -1;
    let bestClassId = -1;
    let bestLabel: SemanticVehicleClass | null = null;

    for (let k = 0; k < validAllowed.length; k++) {
      const entry = validAllowed[k];
      const clsProb = outputData[offset + 5 + entry.id];
      const score = objConf * clsProb;
      if (score > bestScore) {
        bestScore = score;
        bestClassId = entry.id;
        bestLabel = entry.label;
      }
    }

    if (bestLabel === null || !Number.isFinite(bestScore) || bestScore < confThresh) {
      continue;
    }

    const tx = outputData[offset];
    const ty = outputData[offset + 1];
    const tw = outputData[offset + 2];
    const th = outputData[offset + 3];

    let cx: number;
    let cy: number;
    let bw: number;
    let bh: number;

    if (grid) {
      const stride = grid.strides[i];
      cx = (tx + grid.gridX[i]) * stride;
      cy = (ty + grid.gridY[i]) * stride;
      // Guard against extreme exp overflow on corrupted tensors
      bw = Math.exp(Math.max(-10, Math.min(10, tw))) * stride;
      bh = Math.exp(Math.max(-10, Math.min(10, th))) * stride;
    } else {
      cx = tx;
      cy = ty;
      bw = tw;
      bh = th;
    }

    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(bw) || !Number.isFinite(bh)) {
      continue;
    }

    // Undo letterbox offset + uniform scale back to source video pixel space
    const rawX1 = (cx - bw / 2 - padX) * invRatio;
    const rawY1 = (cy - bh / 2 - padY) * invRatio;
    const rawX2 = (cx + bw / 2 - padX) * invRatio;
    const rawY2 = (cy + bh / 2 - padY) * invRatio;

    const x1 = Math.max(0, Math.min(srcW, rawX1));
    const y1 = Math.max(0, Math.min(srcH, rawY1));
    const x2 = Math.max(0, Math.min(srcW, rawX2));
    const y2 = Math.max(0, Math.min(srcH, rawY2));

    if (x2 - x1 < 4 || y2 - y1 < 4) continue;

    if (roiBounds) {
      const boxCy = (y1 + y2) / 2;
      if (boxCy < roiBounds.y1 || boxCy > roiBounds.y2) {
        continue;
      }
    }

    candidates.push({
      x1,
      y1,
      x2,
      y2,
      classId: bestClassId,
      className: bestLabel,
      confidence: bestScore,
    });
  }

  const kept = applyClassAwareNms(
    candidates,
    options.nmsIouThreshold,
    options.maxDetections,
  );

  return kept.map((c) => {
    const x = Math.round(c.x1);
    const y = Math.round(c.y1);
    const width = Math.max(1, Math.round(c.x2 - c.x1));
    const height = Math.max(1, Math.round(c.y2 - c.y1));
    return {
      x,
      y,
      width,
      height,
      area: width * height,
      classId: c.classId,
      className: c.className,
      confidence: Number(c.confidence.toFixed(4)),
      source: 'yolox' as const,
    };
  });
}

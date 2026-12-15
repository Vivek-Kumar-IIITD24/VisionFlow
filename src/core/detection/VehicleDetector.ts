import {
  DEFAULT_ALLOWED_VEHICLE_CLASS_IDS,
  VEHICLE_COCO_ID_MAP,
  type VehicleClassName,
} from './cocoClasses';

export type DetectionMethod = 'classical' | 'yolox';

export type ExecutionProvider = 'webgpu' | 'wasm';
export type ExecutionProviderPreference = 'auto' | 'webgpu' | 'wasm';

export type ModelLifecycleStatus =
  | 'not_loaded'
  | 'downloading'
  | 'loading'
  | 'initializing'
  | 'ready'
  | 'running'
  | 'error'
  | 'disposed';

/**
 * Common detection representation returned by both ClassicalVehicleDetector
 * and YOLOXVehicleDetector in full source-frame coordinates (0..PROCESS_WIDTH,
 * 0..PROCESS_HEIGHT).
 */
export interface VehicleDetection {
  x: number;
  y: number;
  width: number;
  height: number;
  area?: number;
  classId?: number;
  className: VehicleClassName;
  confidence?: number;
  source: DetectionMethod;
}

export interface YoloxRuntimeConfig {
  confidenceThreshold: number;
  nmsIouThreshold: number;
  maxDetections: number;
  allowedClassIds: number[];
  providerPreference: ExecutionProviderPreference;
  /** Run inference every Nth frame (1 = every frame, 2 = every 2nd frame, etc.). */
  frameInterval: number;
}

export const DEFAULT_YOLOX_CONFIG: YoloxRuntimeConfig = {
  confidenceThreshold: 0.35,
  nmsIouThreshold: 0.45,
  maxDetections: 100,
  allowedClassIds: [...DEFAULT_ALLOWED_VEHICLE_CLASS_IDS],
  providerPreference: 'auto',
  frameInterval: 1,
};

export function validateYoloxConfig(
  input: Partial<YoloxRuntimeConfig>,
): YoloxRuntimeConfig {
  const conf = Number.isFinite(input.confidenceThreshold)
    ? Math.max(0.05, Math.min(0.95, input.confidenceThreshold as number))
    : DEFAULT_YOLOX_CONFIG.confidenceThreshold;
  const nms = Number.isFinite(input.nmsIouThreshold)
    ? Math.max(0.1, Math.min(0.95, input.nmsIouThreshold as number))
    : DEFAULT_YOLOX_CONFIG.nmsIouThreshold;
  const maxDet = Number.isFinite(input.maxDetections)
    ? Math.max(1, Math.min(300, Math.round(input.maxDetections as number)))
    : DEFAULT_YOLOX_CONFIG.maxDetections;
  const interval = Number.isFinite(input.frameInterval)
    ? Math.max(1, Math.min(10, Math.round(input.frameInterval as number)))
    : DEFAULT_YOLOX_CONFIG.frameInterval;

  const rawAllowed = Array.isArray(input.allowedClassIds)
    ? input.allowedClassIds.filter(
        (id) => Number.isInteger(id) && id in VEHICLE_COCO_ID_MAP,
      )
    : DEFAULT_YOLOX_CONFIG.allowedClassIds;
  const uniqueAllowed = Array.from(new Set(rawAllowed));

  const pref: ExecutionProviderPreference =
    input.providerPreference === 'webgpu' ||
    input.providerPreference === 'wasm' ||
    input.providerPreference === 'auto'
      ? input.providerPreference
      : 'auto';

  return {
    confidenceThreshold: Number(conf.toFixed(2)),
    nmsIouThreshold: Number(nms.toFixed(2)),
    maxDetections: maxDet,
    allowedClassIds: uniqueAllowed,
    providerPreference: pref,
    frameInterval: interval,
  };
}

export interface DetectorCapabilities {
  method: DetectionMethod;
  supportsSemanticClassification: boolean;
  supportsConfidenceScores: boolean;
  supportsForegroundMask: boolean;
  requiresAsyncModelInit: boolean;
}

export interface DetectorResult {
  detections: VehicleDetection[];
  preprocessMs?: number;
  inferenceMs?: number;
  postprocessMs?: number;
}

export interface VehicleDetector<TInput = unknown, TConfig = unknown> {
  initialize(): Promise<void>;
  detect(input: TInput): Promise<DetectorResult> | DetectorResult;
  reset(): void;
  updateConfig(config: Partial<TConfig>): void;
  dispose(): Promise<void> | void;
  getCapabilities(): DetectorCapabilities;
}

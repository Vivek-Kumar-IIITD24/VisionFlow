import {
  YOLOX_TINY_MANIFEST,
  type ModelManifest,
  type ModelPreprocessingSpec,
} from './modelManifest';
import {
  YoloxModelManager,
  type ModelStateSnapshot,
  type YoloxSessionAdapter,
} from './modelManager';
import { decodeYoloxOutput } from './postprocessing';
import {
  YoloxCanvasPreprocessor,
  preprocessRgbaBuffer,
  type PreprocessOutput,
} from './preprocessing';
import {
  DEFAULT_YOLOX_CONFIG,
  validateYoloxConfig,
  type DetectorCapabilities,
  type DetectorResult,
  type VehicleDetector,
  type YoloxRuntimeConfig,
} from './VehicleDetector';

export interface YoloxDetectInput {
  /** Full-resolution browser source canvas (e.g. 1280x720) — preferred in browser. */
  sourceCanvas?: HTMLCanvasElement;
  /** Raw RGBA buffer + dimensions — supported for headless/Node deterministic testing. */
  rgba?: Uint8ClampedArray | Uint8Array;
  sourceWidth?: number;
  sourceHeight?: number;
  /** Optional ROI vertical bounds in source-frame pixels [y1, y2]. */
  roiBounds?: { y1: number; y2: number };
}

export interface YoloxDetectorResult extends DetectorResult {
  preprocessMs: number;
  inferenceMs: number;
  postprocessMs: number;
}

/**
 * Genuine YOLOX ONNX vehicle detector using ONNX Runtime Web (WebGPU / WASM).
 *
 * Accepts either the real YoloxModelManager (browser runtime) or an injected
 * YoloxSessionAdapter mock (deterministic offline unit tests).
 * Runtime config updates (confidence, NMS, maxDetections, allowedClassIds,
 * frameInterval) never trigger ONNX session reinitialization.
 */
export class YOLOXVehicleDetector
  implements VehicleDetector<YoloxDetectInput, YoloxRuntimeConfig>
{
  private readonly manager: YoloxModelManager | null;
  private readonly adapter: YoloxSessionAdapter;
  private readonly manifest: ModelManifest;
  private readonly canvasPreprocessor = new YoloxCanvasPreprocessor();
  private reusableBufferTensor: Float32Array = new Float32Array(0);
  private config: YoloxRuntimeConfig;

  constructor(
    options: {
      manifest?: ModelManifest;
      sessionAdapter?: YoloxSessionAdapter;
      config?: Partial<YoloxRuntimeConfig>;
    } = {},
  ) {
    this.manifest = options.manifest ?? YOLOX_TINY_MANIFEST;
    if (options.sessionAdapter) {
      this.manager = null;
      this.adapter = options.sessionAdapter;
    } else {
      this.manager = new YoloxModelManager(this.manifest);
      this.adapter = this.manager;
    }
    this.config = validateYoloxConfig(options.config ?? DEFAULT_YOLOX_CONFIG);
  }

  public getConfig(): YoloxRuntimeConfig {
    return {
      ...this.config,
      allowedClassIds: [...this.config.allowedClassIds],
    };
  }

  public getModelManager(): YoloxModelManager | null {
    return this.manager;
  }

  public getModelState(): ModelStateSnapshot | null {
    return this.manager ? this.manager.getState() : null;
  }

  public subscribeModelState(
    listener: (snapshot: ModelStateSnapshot) => void,
  ): () => void {
    if (!this.manager) return () => {};
    return this.manager.subscribe(listener);
  }

  public isReady(): boolean {
    return this.manager ? this.manager.isReady() : true;
  }

  public async initialize(): Promise<void> {
    if (this.manager) {
      await this.manager.initialize(this.config.providerPreference);
    }
  }

  public async loadLocalModelFile(file: File): Promise<void> {
    if (!this.manager) {
      throw new Error('Local model loading requires YoloxModelManager.');
    }
    await this.manager.loadLocalFile(file, this.config.providerPreference);
  }

  public cancelLoading(): void {
    this.manager?.cancelLoading();
  }

  public updateConfig(config: Partial<YoloxRuntimeConfig>): void {
    this.config = validateYoloxConfig({ ...this.config, ...config });
  }

  public async detect(input: YoloxDetectInput): Promise<YoloxDetectorResult> {
    const activeSpec: ModelPreprocessingSpec = {
      ...this.manifest.preprocessing,
      inputWidth: this.adapter.inputWidth,
      inputHeight: this.adapter.inputHeight,
    };

    // 1. Preprocessing (full-resolution source canvas or raw RGBA buffer)
    const tPreStart = performance.now();
    let prep: PreprocessOutput;
    if (input.sourceCanvas) {
      prep = this.canvasPreprocessor.preprocessCanvas(
        input.sourceCanvas,
        activeSpec,
      );
    } else if (input.rgba && input.sourceWidth && input.sourceHeight) {
      const neededLen = 3 * activeSpec.inputWidth * activeSpec.inputHeight;
      if (this.reusableBufferTensor.length !== neededLen) {
        this.reusableBufferTensor = new Float32Array(neededLen);
      }
      prep = preprocessRgbaBuffer(
        input.rgba,
        input.sourceWidth,
        input.sourceHeight,
        activeSpec,
        this.reusableBufferTensor,
      );
    } else {
      throw new Error(
        'YOLOXVehicleDetector.detect requires either sourceCanvas or (rgba, sourceWidth, sourceHeight).',
      );
    }
    const preprocessMs = performance.now() - tPreStart;

    // 2. ONNX Runtime inference
    const inferRes = await this.adapter.run(prep.tensorData, prep.dims);

    // 3. YOLOX grid/stride decoding + confidence filter + class-aware NMS
    const tPostStart = performance.now();
    const detections = decodeYoloxOutput(
      inferRes.outputData,
      inferRes.outputDims,
      prep,
      this.manifest.postprocessing,
      {
        confidenceThreshold: this.config.confidenceThreshold,
        nmsIouThreshold: this.config.nmsIouThreshold,
        maxDetections: this.config.maxDetections,
        allowedClassIds: this.config.allowedClassIds,
        roiBounds: input.roiBounds,
      },
    );
    const postprocessMs = performance.now() - tPostStart;

    return {
      detections,
      preprocessMs,
      inferenceMs: inferRes.inferenceMs,
      postprocessMs,
    };
  }

  public reset(): void {
    // YOLOX is a stateless per-frame detector; session stays loaded for reuse.
  }

  public async dispose(): Promise<void> {
    this.canvasPreprocessor.dispose();
    this.reusableBufferTensor = new Float32Array(0);
    await this.adapter.dispose();
  }

  public getCapabilities(): DetectorCapabilities {
    return {
      method: 'yolox',
      supportsSemanticClassification: true,
      supportsConfidenceScores: true,
      supportsForegroundMask: false,
      requiresAsyncModelInit: true,
    };
  }
}

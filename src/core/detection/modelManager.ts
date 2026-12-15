import * as ort from 'onnxruntime-web';
import {
  YOLOX_TINY_MANIFEST,
  validateYoloxTensorShapes,
  verifyModelChecksum,
  type ModelManifest,
} from './modelManifest';
import type {
  ExecutionProvider,
  ExecutionProviderPreference,
  ModelLifecycleStatus,
} from './VehicleDetector';

const CACHE_NAME = 'visionflow-onnx-models-v1';

export interface ModelStateSnapshot {
  status: ModelLifecycleStatus;
  modelName: string;
  fileSizeBytes: number;
  downloadedBytes: number;
  downloadProgressPct: number | null;
  activeProvider: ExecutionProvider | null;
  webGpuAvailable: boolean | null;
  initDurationMs: number | null;
  inputWidth: number;
  inputHeight: number;
  sourceType: 'remote_manifest' | 'local_file';
  errorMessage: string | null;
  providerNote: string | null;
}

export interface OnnxInferenceResult {
  outputData: Float32Array;
  outputDims: number[];
  inferenceMs: number;
}

export interface YoloxSessionAdapter {
  readonly inputName: string;
  readonly outputName: string;
  readonly inputWidth: number;
  readonly inputHeight: number;
  run(tensorData: Float32Array, dims: [1, 3, number, number]): Promise<OnnxInferenceResult>;
  dispose(): Promise<void>;
}

interface InternalOrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  inputMetadata?: ReadonlyArray<{ shape?: ReadonlyArray<number | string> }>;
  outputMetadata?: ReadonlyArray<{ shape?: ReadonlyArray<number | string> }>;
  run(
    feeds: Record<string, ort.Tensor>,
  ): Promise<Record<string, ort.Tensor>>;
  release(): Promise<void>;
}

/**
 * Checks whether the current browser actually supports WebGPU by requesting a
 * real GPUAdapter (never assumes GPU availability based on hardware marketing).
 */
export async function detectWebGpuSupport(): Promise<boolean> {
  if (typeof navigator === 'undefined') return false;
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<unknown> } }).gpu;
  if (!gpu || typeof gpu.requestAdapter !== 'function') return false;
  try {
    const adapter = await gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

function configureOrtWasmEnv(): void {
  if (typeof window !== 'undefined') {
    ort.env.wasm.wasmPaths = '/ort-wasm/';
    // Multi-threaded WASM requires SharedArrayBuffer (COOP/COEP crossOriginIsolated).
    const canThread =
      typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
    const cores =
      typeof navigator !== 'undefined' && navigator.hardwareConcurrency
        ? navigator.hardwareConcurrency
        : 2;
    ort.env.wasm.numThreads = canThread ? Math.min(4, Math.max(1, cores)) : 1;
    ort.env.wasm.simd = true;
  }
}

async function readFromBrowserCache(url: string): Promise<ArrayBuffer | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(CACHE_NAME);
    const matched = await cache.match(url);
    if (!matched) return null;
    return await matched.arrayBuffer();
  } catch {
    return null;
  }
}

async function writeToBrowserCache(
  url: string,
  bytes: ArrayBuffer,
): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(CACHE_NAME);
    const resp = new Response(bytes.slice(0), {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
      },
    });
    await cache.put(url, resp);
  } catch {
    // Ignore Cache API quota or private-mode restrictions
  }
}

/**
 * Manages the full lifecycle of the pretrained YOLOX ONNX model in the browser:
 * downloading with streaming progress, SHA-256 verification, WebGPU + WASM
 * execution provider initialization, tensor shape validation, inference
 * execution with strict tensor disposal, cancellation, and clean session teardown.
 */
export class YoloxModelManager implements YoloxSessionAdapter {
  private readonly manifest: ModelManifest;
  private session: InternalOrtSession | null = null;
  private cachedModelBytes: ArrayBuffer | null = null;
  private cachedSourceKey: string | null = null;
  private abortController: AbortController | null = null;
  private loadGeneration = 0;

  private listeners = new Set<(snapshot: ModelStateSnapshot) => void>();
  private state: ModelStateSnapshot;

  public inputName: string;
  public outputName: string;
  public inputWidth: number;
  public inputHeight: number;

  constructor(manifest: ModelManifest = YOLOX_TINY_MANIFEST) {
    this.manifest = manifest;
    this.inputName = manifest.inputName;
    this.outputName = manifest.outputName;
    this.inputWidth = manifest.preprocessing.inputWidth;
    this.inputHeight = manifest.preprocessing.inputHeight;
    this.state = {
      status: 'not_loaded',
      modelName: manifest.name,
      fileSizeBytes: manifest.fileSizeBytes,
      downloadedBytes: 0,
      downloadProgressPct: null,
      activeProvider: null,
      webGpuAvailable: null,
      initDurationMs: null,
      inputWidth: this.inputWidth,
      inputHeight: this.inputHeight,
      sourceType: 'remote_manifest',
      errorMessage: null,
      providerNote: null,
    };
  }

  public getManifest(): ModelManifest {
    return this.manifest;
  }

  public getState(): ModelStateSnapshot {
    return { ...this.state };
  }

  public isReady(): boolean {
    return (
      this.session !== null &&
      (this.state.status === 'ready' || this.state.status === 'running')
    );
  }

  public subscribe(listener: (snapshot: ModelStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(patch: Partial<ModelStateSnapshot>): void {
    this.state = { ...this.state, ...patch };
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  /**
   * Cancels any in-flight download or initialization without throwing.
   */
  public cancelLoading(): void {
    this.loadGeneration += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (
      this.state.status === 'downloading' ||
      this.state.status === 'loading' ||
      this.state.status === 'initializing'
    ) {
      this.emit({
        status: this.session ? 'ready' : 'not_loaded',
        downloadProgressPct: null,
        errorMessage: null,
      });
    }
  }

  /**
   * Downloads (or loads from cache), verifies SHA-256 checksum, and initializes
   * the pinned YOLOX ONNX model session using WebGPU -> WASM fallback.
   */
  public async initialize(
    providerPreference: ExecutionProviderPreference = 'auto',
  ): Promise<void> {
    if (
      this.session &&
      this.cachedSourceKey === this.manifest.downloadUrl &&
      this.matchesProviderPreference(providerPreference)
    ) {
      return;
    }

    const gen = ++this.loadGeneration;
    if (this.abortController) {
      this.abortController.abort();
    }
    const controller = new AbortController();
    this.abortController = controller;

    const totalStart = performance.now();

    try {
      let modelBytes: ArrayBuffer;

      if (
        this.cachedModelBytes &&
        this.cachedSourceKey === this.manifest.downloadUrl
      ) {
        modelBytes = this.cachedModelBytes;
        this.emit({
          status: 'loading',
          modelName: this.manifest.name,
          fileSizeBytes: modelBytes.byteLength,
          downloadedBytes: modelBytes.byteLength,
          downloadProgressPct: 100,
          sourceType: 'remote_manifest',
          errorMessage: null,
          providerNote: null,
        });
      } else {
        this.emit({
          status: 'downloading',
          modelName: this.manifest.name,
          fileSizeBytes: this.manifest.fileSizeBytes,
          downloadedBytes: 0,
          downloadProgressPct: 0,
          sourceType: 'remote_manifest',
          errorMessage: null,
          providerNote: null,
        });

        const cached = await readFromBrowserCache(this.manifest.downloadUrl);
        if (gen !== this.loadGeneration) return;

        if (cached && cached.byteLength > 0) {
          const check = await verifyModelChecksum(cached, this.manifest.sha256);
          if (check.valid) {
            modelBytes = cached;
            this.emit({
              status: 'loading',
              fileSizeBytes: cached.byteLength,
              downloadedBytes: cached.byteLength,
              downloadProgressPct: 100,
            });
          } else {
            modelBytes = await this.downloadRemoteWeights(controller.signal, gen);
          }
        } else {
          modelBytes = await this.downloadRemoteWeights(controller.signal, gen);
        }

        if (gen !== this.loadGeneration) return;

        this.emit({ status: 'loading', downloadProgressPct: 100 });
        const verification = await verifyModelChecksum(
          modelBytes,
          this.manifest.sha256,
        );
        if (gen !== this.loadGeneration) return;

        if (!verification.valid) {
          throw new Error(
            `Model SHA-256 checksum mismatch. Expected ${verification.expectedSha256.slice(0, 12)}..., got ${verification.actualSha256.slice(0, 12)}...`,
          );
        }

        this.cachedModelBytes = modelBytes;
        this.cachedSourceKey = this.manifest.downloadUrl;
        void writeToBrowserCache(this.manifest.downloadUrl, modelBytes);
      }

      await this.createValidatedSession(
        modelBytes,
        this.manifest.name,
        'remote_manifest',
        providerPreference,
        gen,
        totalStart,
      );
    } catch (err) {
      if (gen !== this.loadGeneration) return;
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.emit({ status: this.session ? 'ready' : 'not_loaded' });
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : 'Failed to load YOLOX ONNX model.';
      this.emit({
        status: 'error',
        errorMessage: message,
        activeProvider: null,
      });
      throw err;
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  /**
   * Loads a user-selected local .onnx checkpoint for development or offline use,
   * validating ONNX compatibility and tensor shapes before accepting it.
   */
  public async loadLocalFile(
    file: File,
    providerPreference: ExecutionProviderPreference = 'auto',
  ): Promise<void> {
    if (!file.name.toLowerCase().endsWith('.onnx')) {
      const msg = 'Selected model file must have a .onnx extension.';
      this.emit({ status: 'error', errorMessage: msg });
      throw new Error(msg);
    }
    if (file.size <= 0) {
      const msg = 'Selected ONNX file is empty (0 bytes).';
      this.emit({ status: 'error', errorMessage: msg });
      throw new Error(msg);
    }

    const gen = ++this.loadGeneration;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    const totalStart = performance.now();
    this.emit({
      status: 'loading',
      modelName: `${file.name} (Local)`,
      fileSizeBytes: file.size,
      downloadedBytes: file.size,
      downloadProgressPct: 100,
      sourceType: 'local_file',
      errorMessage: null,
      providerNote: null,
    });

    try {
      const bytes = await file.arrayBuffer();
      if (gen !== this.loadGeneration) return;

      this.cachedModelBytes = bytes;
      this.cachedSourceKey = `local:${file.name}:${file.size}`;

      await this.createValidatedSession(
        bytes,
        `${file.name} (Local)`,
        'local_file',
        providerPreference,
        gen,
        totalStart,
      );
    } catch (err) {
      if (gen !== this.loadGeneration) return;
      const message =
        err instanceof Error ? err.message : 'Failed to initialize local ONNX model.';
      this.emit({
        status: 'error',
        errorMessage: message,
        activeProvider: null,
      });
      throw err;
    }
  }

  private matchesProviderPreference(pref: ExecutionProviderPreference): boolean {
    if (!this.state.activeProvider) return false;
    if (pref === 'auto') return true;
    if (pref === 'wasm') return this.state.activeProvider === 'wasm';
    return this.state.activeProvider === 'webgpu';
  }

  private async downloadRemoteWeights(
    signal: AbortSignal,
    gen: number,
  ): Promise<ArrayBuffer> {
    let response: Response;
    try {
      response = await fetch(this.manifest.downloadUrl, {
        mode: 'cors',
        signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new Error(
        'Could not download YOLOX-Tiny weights due to a network or CORS issue. You can retry or load a local YOLOX .onnx file.',
      );
    }

    if (!response.ok) {
      throw new Error(
        `Model download failed with HTTP ${response.status}. You can retry or select a compatible local .onnx model.`,
      );
    }

    const headerLen = Number(response.headers.get('content-length') || 0);
    const totalBytes = headerLen > 0 ? headerLen : this.manifest.fileSizeBytes;

    if (!response.body) {
      const buf = await response.arrayBuffer();
      return buf;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    let lastEmitTs = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (gen !== this.loadGeneration) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Model load cancelled', 'AbortError');
      }
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        const now = performance.now();
        if (now - lastEmitTs >= 80 || received >= totalBytes) {
          lastEmitTs = now;
          const pct =
            totalBytes > 0
              ? Math.min(99, Math.round((received / totalBytes) * 100))
              : null;
          this.emit({
            downloadedBytes: received,
            fileSizeBytes: totalBytes,
            downloadProgressPct: pct,
          });
        }
      }
    }

    const combined = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined.buffer;
  }

  private async createValidatedSession(
    bytes: ArrayBuffer,
    modelName: string,
    sourceType: 'remote_manifest' | 'local_file',
    providerPreference: ExecutionProviderPreference,
    gen: number,
    totalStart: number,
  ): Promise<void> {
    this.emit({ status: 'initializing', modelName, sourceType });
    configureOrtWasmEnv();

    const webGpuAvailable = await detectWebGpuSupport();
    if (gen !== this.loadGeneration) return;

    const tryWebGpu =
      providerPreference !== 'wasm' && webGpuAvailable;

    let createdSession: InternalOrtSession | null = null;
    let activeProvider: ExecutionProvider | null = null;
    let providerNote: string | null = null;

    if (tryWebGpu) {
      try {
        createdSession = (await ort.InferenceSession.create(
          new Uint8Array(bytes),
          {
            executionProviders: ['webgpu'],
            graphOptimizationLevel: 'all',
          },
        )) as unknown as InternalOrtSession;
        activeProvider = 'webgpu';
      } catch (webGpuErr) {
        const reason =
          webGpuErr instanceof Error ? webGpuErr.message : 'WebGPU init failed';
        providerNote = `WebGPU unavailable (${reason}); running on WASM CPU.`;
      }
    } else if (providerPreference === 'webgpu' && !webGpuAvailable) {
      providerNote = 'WebGPU not supported by this browser/device; running on WASM CPU.';
    }

    if (!createdSession) {
      try {
        createdSession = (await ort.InferenceSession.create(
          new Uint8Array(bytes),
          {
            executionProviders: ['wasm'],
            graphOptimizationLevel: 'all',
          },
        )) as unknown as InternalOrtSession;
        activeProvider = 'wasm';
      } catch (wasmErr) {
        const msg =
          wasmErr instanceof Error ? wasmErr.message : 'WASM initialization error';
        throw new Error(
          `ONNX Runtime failed to initialize model on both WebGPU and WASM: ${msg}`,
        );
      }
    }

    if (gen !== this.loadGeneration) {
      await createdSession.release().catch(() => {});
      return;
    }

    // Validate actual ONNX input/output metadata against YOLOX expectations
    const inName = createdSession.inputNames[0];
    const outName = createdSession.outputNames[0];
    if (!inName || !outName) {
      await createdSession.release().catch(() => {});
      throw new Error('ONNX model does not expose valid input and output tensors.');
    }

    const inShape = createdSession.inputMetadata?.[0]?.shape;
    const outShape = createdSession.outputMetadata?.[0]?.shape;
    const shapeValidation = validateYoloxTensorShapes(
      inShape,
      outShape,
      this.manifest,
    );
    if (!shapeValidation.valid) {
      await createdSession.release().catch(() => {});
      throw new Error(
        shapeValidation.error ?? 'Unsupported YOLOX ONNX tensor shape.',
      );
    }

    // Release previous session cleanly before swapping
    const previous = this.session;
    this.session = createdSession;
    this.inputName = inName;
    this.outputName = outName;
    this.inputWidth = shapeValidation.inputWidth;
    this.inputHeight = shapeValidation.inputHeight;

    if (previous) {
      await previous.release().catch(() => {});
    }

    const initDurationMs = Number((performance.now() - totalStart).toFixed(1));
    this.emit({
      status: 'ready',
      modelName,
      fileSizeBytes: bytes.byteLength,
      downloadedBytes: bytes.byteLength,
      downloadProgressPct: 100,
      activeProvider,
      webGpuAvailable,
      initDurationMs,
      inputWidth: this.inputWidth,
      inputHeight: this.inputHeight,
      sourceType,
      errorMessage: null,
      providerNote,
    });
  }

  public async run(
    tensorData: Float32Array,
    dims: [1, 3, number, number],
  ): Promise<OnnxInferenceResult> {
    if (!this.session) {
      throw new Error('YOLOX ONNX session is not initialized.');
    }

    const prevStatus = this.state.status;
    if (prevStatus === 'ready') {
      this.state = { ...this.state, status: 'running' };
    }

    const inputTensor = new ort.Tensor('float32', tensorData, dims);
    let results: Record<string, ort.Tensor> | null = null;

    try {
      const t0 = performance.now();
      results = await this.session.run({ [this.inputName]: inputTensor });
      const inferenceMs = performance.now() - t0;

      const outTensor = results[this.outputName];
      if (!outTensor) {
        throw new Error(`Missing expected ONNX output tensor "${this.outputName}".`);
      }

      const raw = outTensor.data;
      if (!(raw instanceof Float32Array)) {
        throw new Error(`Unexpected ONNX output data type "${outTensor.type}".`);
      }

      // Copy output slice out before disposing the ONNX runtime tensor
      const outputData = new Float32Array(raw.length);
      outputData.set(raw);
      const outputDims = Array.from(outTensor.dims, (d) => Number(d));

      return { outputData, outputDims, inferenceMs };
    } finally {
      inputTensor.dispose();
      if (results) {
        for (const key of Object.keys(results)) {
          const t = results[key];
          if (t && typeof t.dispose === 'function') {
            t.dispose();
          }
        }
      }
    }
  }

  public async dispose(): Promise<void> {
    this.loadGeneration += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    const existing = this.session;
    this.session = null;
    if (existing) {
      await existing.release().catch(() => {});
    }
    this.emit({
      status: 'disposed',
      activeProvider: null,
      downloadProgressPct: null,
    });
  }
}

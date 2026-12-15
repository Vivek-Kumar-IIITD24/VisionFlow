import { VEHICLE_COCO_ID_MAP, type SemanticVehicleClass } from './cocoClasses';

export type ChannelOrder = 'BGR' | 'RGB';
export type LetterboxAlignment = 'top-left' | 'center';

export interface ModelPreprocessingSpec {
  inputWidth: number;
  inputHeight: number;
  channelOrder: ChannelOrder;
  pixelRange: '[0, 255]' | '[0, 1]';
  normalizeToUnit: boolean;
  padValue: number;
  letterboxAlignment: LetterboxAlignment;
  tensorLayout: 'NCHW';
}

export interface ModelPostprocessingSpec {
  decodedInGraph: boolean;
  strides: readonly number[];
  boxFormat: 'cxcywh_grid_offset' | 'cxcywh_pixels';
  confidenceFormula: 'objectness * classProbability';
  numClasses: number;
  classAwareNms: boolean;
}

export interface ModelManifest {
  id: string;
  name: string;
  architecture: string;
  sourceRepository: string;
  upstreamRepository: string;
  sourceRevision: string;
  downloadUrl: string;
  license: string;
  licenseNotice: string;
  sha256: string;
  fileSizeBytes: number;
  inputName: string;
  outputName: string;
  inputShape: readonly [number, number, number, number];
  inputDataType: 'float32';
  outputShape: readonly [number, number, number];
  cocoVehicleClasses: Readonly<Record<number, SemanticVehicleClass>>;
  preprocessing: ModelPreprocessingSpec;
  postprocessing: ModelPostprocessingSpec;
}

/**
 * Verified Apache-2.0 YOLOX-Tiny ONNX model manifest.
 *
 * All metadata below was verified directly against the actual ONNX graph and
 * Hugging Face LFS metadata at pinned commit 9206d80cbad9ed54986edeff8d7457eb5333882a:
 *  - Input:  "images", float32, [1, 3, 416, 416]
 *  - Output: "output", float32, [1, 3549, 85] (52^2 + 26^2 + 13^2 = 3549 anchors)
 *  - Preprocessing: Megvii YOLOX preproc() — top-left letterbox with pad=114,
 *    BGR channel order, raw [0, 255] float32 values, NCHW layout.
 *  - Postprocessing: Raw grid-offset output (decode_in_inference=False); requires
 *    demo_postprocess with strides [8, 16, 32], score = obj_conf * class_prob.
 */
export const YOLOX_TINY_MANIFEST: ModelManifest = {
  id: 'yolox-tiny-coco',
  name: 'YOLOX-Tiny (COCO)',
  architecture: 'YOLOX-Tiny (CSPDarknet + PAFPN + Decoupled Head)',
  sourceRepository: 'https://huggingface.co/Heliosoph/yolox-onnx',
  upstreamRepository: 'https://github.com/Megvii-BaseDetection/YOLOX',
  sourceRevision: '9206d80cbad9ed54986edeff8d7457eb5333882a',
  downloadUrl:
    'https://huggingface.co/Heliosoph/yolox-onnx/resolve/9206d80cbad9ed54986edeff8d7457eb5333882a/yolox_tiny.onnx',
  license: 'Apache-2.0',
  licenseNotice:
    'Pretrained YOLOX-Tiny ONNX checkpoint from Megvii-BaseDetection/YOLOX via Heliosoph/yolox-onnx. Licensed under Apache-2.0.',
  sha256: '427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7',
  fileSizeBytes: 20_219_662,
  inputName: 'images',
  outputName: 'output',
  inputShape: [1, 3, 416, 416],
  inputDataType: 'float32',
  outputShape: [1, 3549, 85],
  cocoVehicleClasses: VEHICLE_COCO_ID_MAP,
  preprocessing: {
    inputWidth: 416,
    inputHeight: 416,
    channelOrder: 'BGR',
    pixelRange: '[0, 255]',
    normalizeToUnit: false,
    padValue: 114,
    letterboxAlignment: 'top-left',
    tensorLayout: 'NCHW',
  },
  postprocessing: {
    decodedInGraph: false,
    strides: [8, 16, 32],
    boxFormat: 'cxcywh_grid_offset',
    confidenceFormula: 'objectness * classProbability',
    numClasses: 80,
    classAwareNms: true,
  },
};

export interface ManifestValidationResult {
  valid: boolean;
  errors: string[];
}

export function expectedYoloxAnchorCount(
  width: number,
  height: number,
  strides: readonly number[],
): number {
  let total = 0;
  for (const s of strides) {
    if (s <= 0 || width % s !== 0 || height % s !== 0) return -1;
    total += (width / s) * (height / s);
  }
  return total;
}

export function validateModelManifest(
  manifest: ModelManifest,
): ManifestValidationResult {
  const errors: string[] = [];

  if (!manifest.name.trim()) errors.push('Model name is required.');
  if (!manifest.sourceRevision.trim()) errors.push('Pinned source revision is required.');
  if (!/^https:\/\//.test(manifest.downloadUrl)) {
    errors.push('Model download URL must use HTTPS.');
  }
  if (!/^[a-f0-9]{64}$/i.test(manifest.sha256)) {
    errors.push('Model SHA-256 checksum must be a 64-character hex digest.');
  }
  if (!Number.isFinite(manifest.fileSizeBytes) || manifest.fileSizeBytes <= 0) {
    errors.push('Model fileSizeBytes must be positive.');
  }

  const [batch, channels, inH, inW] = manifest.inputShape;
  if (batch !== 1) errors.push(`Expected batch size 1, got ${batch}.`);
  if (channels !== 3) errors.push(`Expected 3 input channels, got ${channels}.`);
  if (inH <= 0 || inW <= 0 || inH % 32 !== 0 || inW % 32 !== 0) {
    errors.push(`Input spatial dimensions [${inH}, ${inW}] must be positive multiples of 32.`);
  }
  if (
    manifest.preprocessing.inputHeight !== inH ||
    manifest.preprocessing.inputWidth !== inW
  ) {
    errors.push('Preprocessing inputWidth/inputHeight must match inputShape.');
  }

  const [outBatch, numAnchors, attrs] = manifest.outputShape;
  if (outBatch !== 1) errors.push(`Expected output batch size 1, got ${outBatch}.`);
  const expectedAnchors = expectedYoloxAnchorCount(
    inW,
    inH,
    manifest.postprocessing.strides,
  );
  if (expectedAnchors !== numAnchors) {
    errors.push(
      `Output anchor count ${numAnchors} does not match strides [${manifest.postprocessing.strides.join(', ')}] for ${inW}x${inH} (expected ${expectedAnchors}).`,
    );
  }
  if (attrs !== 5 + manifest.postprocessing.numClasses) {
    errors.push(
      `Output attribute count ${attrs} must equal 5 + numClasses (${5 + manifest.postprocessing.numClasses}).`,
    );
  }

  return { valid: errors.length === 0, errors };
}

export interface TensorShapeValidationResult {
  valid: boolean;
  inputWidth: number;
  inputHeight: number;
  numAnchors: number;
  numAttributes: number;
  error?: string;
}

/**
 * Validates actual ONNX session input/output tensor shapes (including local
 * user-supplied YOLOX ONNX checkpoints such as YOLOX-Nano 416 or YOLOX-S 640).
 */
export function validateYoloxTensorShapes(
  inputShape: ReadonlyArray<number | string> | undefined,
  outputShape: ReadonlyArray<number | string> | undefined,
  fallbackManifest: ModelManifest = YOLOX_TINY_MANIFEST,
): TensorShapeValidationResult {
  const inShape = inputShape ?? fallbackManifest.inputShape;
  const outShape = outputShape ?? fallbackManifest.outputShape;

  if (inShape.length !== 4) {
    return {
      valid: false,
      inputWidth: 0,
      inputHeight: 0,
      numAnchors: 0,
      numAttributes: 0,
      error: `Unsupported ONNX input rank ${inShape.length}; expected 4D NCHW [1, 3, H, W].`,
    };
  }

  const c = Number(inShape[1]);
  const h = Number(inShape[2]) || fallbackManifest.preprocessing.inputHeight;
  const w = Number(inShape[3]) || fallbackManifest.preprocessing.inputWidth;

  if (c !== 3) {
    return {
      valid: false,
      inputWidth: w,
      inputHeight: h,
      numAnchors: 0,
      numAttributes: 0,
      error: `Unsupported ONNX input channels (${String(inShape[1])}); expected 3.`,
    };
  }

  if (!Number.isInteger(h) || !Number.isInteger(w) || h <= 0 || w <= 0 || h % 32 !== 0 || w % 32 !== 0) {
    return {
      valid: false,
      inputWidth: w,
      inputHeight: h,
      numAnchors: 0,
      numAttributes: 0,
      error: `Unsupported ONNX input dimensions ${w}x${h}; dimensions must be positive multiples of 32.`,
    };
  }

  if (outShape.length !== 3) {
    return {
      valid: false,
      inputWidth: w,
      inputHeight: h,
      numAnchors: 0,
      numAttributes: 0,
      error: `Unsupported ONNX output rank ${outShape.length}; expected 3D [1, anchors, 85].`,
    };
  }

  const expectedAnchors = expectedYoloxAnchorCount(
    w,
    h,
    fallbackManifest.postprocessing.strides,
  );
  const rawAnchors = Number(outShape[1]);
  const numAnchors = Number.isInteger(rawAnchors) && rawAnchors > 0 ? rawAnchors : expectedAnchors;
  const numAttributes = Number(outShape[2]);

  if (numAttributes !== 85) {
    return {
      valid: false,
      inputWidth: w,
      inputHeight: h,
      numAnchors,
      numAttributes,
      error: `Unsupported YOLOX output attribute dimension (${String(outShape[2])}); expected 85 (4 box + 1 obj + 80 COCO classes).`,
    };
  }

  if (numAnchors !== expectedAnchors) {
    return {
      valid: false,
      inputWidth: w,
      inputHeight: h,
      numAnchors,
      numAttributes,
      error: `Output anchor dimension (${numAnchors}) does not match expected YOLOX grid count (${expectedAnchors}) for ${w}x${h} input.`,
    };
  }

  return {
    valid: true,
    inputWidth: w,
    inputHeight: h,
    numAnchors,
    numAttributes,
  };
}

/**
 * Computes lowercase SHA-256 hex digest using Web Crypto API (browser + Node >= 19).
 */
export async function computeSha256Hex(
  data: ArrayBuffer | Uint8Array,
): Promise<string> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function verifyModelChecksum(
  data: ArrayBuffer | Uint8Array,
  expectedSha256: string,
): Promise<{ valid: boolean; actualSha256: string; expectedSha256: string }> {
  const actualSha256 = await computeSha256Hex(data);
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  return {
    valid: actualSha256 === normalizedExpected,
    actualSha256,
    expectedSha256: normalizedExpected,
  };
}

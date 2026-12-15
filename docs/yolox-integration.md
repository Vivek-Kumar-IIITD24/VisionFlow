# YOLOX Deep Learning Integration — VisionFlow 2.0

This document describes the architecture, verified model manifest, preprocessing/postprocessing math, browser runtime behavior, and tracker integration for **METHOD B — YOLOX Deep Learning Detection** in VisionFlow.

## 1. Dual Detection Architecture

VisionFlow supports two selectable detection engines feeding the **same shared tracking and counting pipeline**:

| Component | METHOD A — Classical CV | METHOD B — YOLOX AI |
| :--- | :--- | :--- |
| Detector Class | `ClassicalVehicleDetector` | `YOLOXVehicleDetector` |
| Underlying Method | Adaptive Single-Gaussian Background Subtraction | Pretrained YOLOX-Tiny ONNX (`onnxruntime-web`) |
| Input Resolution | `320×180` analysis canvas | Full `1280×720` source canvas letterboxed to `416×416` |
| Semantic Classes | None (labeled `'Moving Object'`) | COCO vehicles (`Bicycle`, `Car`, `Motorcycle`, `Bus`, `Truck`) |
| Confidence Score | Not applicable (`undefined`) | `obj_conf × class_prob` in `[0, 1]` |
| Foreground Mask & Road Occupancy | Measured (`%` ROI foreground) | Not applicable (`N/A`) |
| Execution Backend | Synchronous Canvas 2D / CPU | Asynchronous ONNX Runtime Web (`WebGPU` → `WASM` fallback) |
| Tracker & Counter | Shared `MultiObjectTracker` + `VehicleCounter` | Shared `MultiObjectTracker` + `VehicleCounter` |

## 2. Verified Model Source & Licensing

- **Model**: YOLOX-Tiny (COCO 80-class pretrained checkpoint)
- **Upstream Framework**: [Megvii-BaseDetection/YOLOX](https://github.com/Megvii-BaseDetection/YOLOX)
- **ONNX Host Repository**: [Heliosoph/yolox-onnx](https://huggingface.co/Heliosoph/yolox-onnx)
- **Pinned Commit SHA**: `9206d80cbad9ed54986edeff8d7457eb5333882a`
- **Download URL**: `https://huggingface.co/Heliosoph/yolox-onnx/resolve/9206d80cbad9ed54986edeff8d7457eb5333882a/yolox_tiny.onnx`
- **License**: **Apache-2.0** (permissive commercial & open-source license; no AGPL/GPL restriction)
- **Binary Size**: `20,219,662` bytes (`19.28 MB`)
- **Verified SHA-256**: `427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7`
- **Weight Storage Policy**: Model binaries are **not** committed to git. Weights are fetched on demand when the user selects YOLOX AI, verified against the pinned SHA-256 checksum via `crypto.subtle.digest('SHA-256', ...)`, cached in the browser Cache API (`visionflow-onnx-models-v1`), and can also be loaded from a local `.onnx` file via the Inspector sidebar.

### Inspected ONNX Graph Metadata

Verified directly by loading the binary with `onnxruntime-web`:
- **Input tensor**: `images` — `float32`, shape `[1, 3, 416, 416]` (NCHW)
- **Output tensor**: `output` — `float32`, shape `[1, 3549, 85]`
  - Anchor count verification: $(416/8)^2 + (416/16)^2 + (416/32)^2 = 52^2 + 26^2 + 13^2 = 2704 + 676 + 169 = 3549$.
  - Attributes per anchor (`85`): `[tx, ty, tw, th, obj_conf, class_prob_0, ..., class_prob_79]`.
  - Raw grid offsets (`decode_in_inference = False`), with `obj_conf` and `class_probs` already sigmoid-activated in `[0, 1]`.

## 3. Exact Preprocessing Pipeline (`src/core/detection/preprocessing.ts`)

Matches official Megvii YOLOX `preproc()` (`yolox/data/data_augment.py` and `tools/demo.py`):
1. Read from the full-resolution `1280×720` source canvas (never the `320×180` classical analysis grid).
2. Compute aspect-ratio-preserving scale: $r = \min(416 / W, 416 / H)$. For `1280×720`, $r = 416 / 1280 = 0.325$, resized dimensions `416×234`.
3. Fill reusable `416×416` offscreen canvas with constant pad value `rgb(114, 114, 114)` and draw the resized frame **top-left aligned** at `(0, 0)`.
4. Pack RGBA pixels into a pre-allocated `Float32Array(3 × 416 × 416)` in **NCHW** layout with **BGR** channel ordering and raw **`[0, 255]`** pixel values (no `/255.0` division, no ImageNet mean/std subtraction).

## 4. Exact Postprocessing Pipeline (`src/core/detection/postprocessing.ts`, `nms.ts`)

Matches official Megvii YOLOX `demo_postprocess()`:
1. Validate output tensor rank (`[1, N, 85]`), anchor count (`3549` for `416×416`), and buffer length.
2. Decode raw grid offsets using cached stride table `strides = [8, 16, 32]`:
   $$cx = (tx + \text{gridX}) \cdot s, \quad cy = (ty + \text{gridY}) \cdot s, \quad w = e^{tw} \cdot s, \quad h = e^{th} \cdot s$$
3. Compute final vehicle score `score = obj_conf × class_prob` across the enabled COCO vehicle IDs (`1: Bicycle`, `2: Car`, `3: Motorcycle`, `5: Bus`, `7: Truck`). Ignore non-vehicle COCO classes (persons, traffic lights, etc.).
4. Filter by `confidenceThreshold` (default `0.35`), un-letterbox by dividing `(x1, y1, x2, y2)` by `scale`, clip strictly to `[0, sourceWidth] × [0, sourceHeight]`, and optionally filter centroids against the active ROI vertical bounds.
5. Apply **class-aware Non-Maximum Suppression** (`nmsIouThreshold`, default `0.45`, capped at `maxDetections`, default `100`) so overlapping duplicate detections of the same class are suppressed while adjacent different classes (e.g., `Car` next to `Truck`) remain distinct.

## 5. Browser Execution & Async Inference (`modelManager.ts`, `App.tsx`)

- **WebGPU Detection**: Probes real `navigator.gpu.requestAdapter()`. When `providerPreference` is `'auto'` or `'webgpu'` and an adapter exists, attempts `executionProviders: ['webgpu']`; on failure or unsupported browser, transparently falls back to `executionProviders: ['wasm']` and displays the active provider truthfully in the UI.
- **WASM Asset Serving**: Vite plugin in `vite.config.ts` serves ONNX Runtime Web WASM/MJS binaries locally under `/ort-wasm/` (and copies them to `dist/ort-wasm/` for production builds) with zero CDN dependency.
- **Non-Overlapping Latest-Frame-Wins Loop**: `App.tsx` maintains an `inferenceInFlightRef` guard and monotonic `runGenerationRef`. Video playback stays responsive while inference runs; overlapping inference requests are never queued, skipped ticks are counted honestly in `PipelinePerfMonitor`, and stale async results are discarded immediately on detector switch, source switch, seek, or reset.
- **Memory Management**: Every `ort.Tensor` input and output is disposed inside `try / finally`, output slices are copied prior to disposal, and `InferenceSession.release()` runs cleanly on teardown or model swap.

## 6. Shared Hungarian Tracker & Class Stability Voting (`tracker.ts`, `vehicleCounter.ts`)

YOLOX detections enter the exact same `MultiObjectTracker` (constant-velocity prediction + IoU/distance Hungarian assignment) and `VehicleCounter` (genuine signed-distance directional line crossing) as Classical CV:
- Each track maintains exponentially decayed (`0.9×` per frame) confidence-weighted class votes (`classVotes`).
- Transient single-frame misclassifications (e.g., a low-confidence `Truck` flicker on a confirmed `Car` track) cannot immediately flip the track's label.
- `VehicleCounter` records cumulative total count, directional counts (`down`/`up` or `right`/`left`), class-wise totals (`Car`, `Truck`, `Bus`, `Motorcycle`, `Bicycle`), and directional class breakdowns, exported directly to CSV.

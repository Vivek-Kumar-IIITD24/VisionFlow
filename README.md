# VisionFlow — Traffic Analytics & Vehicle Intelligence (Phase 2)

A browser-based real-time traffic analytics application built with **React 19, TypeScript, Vite, Tailwind CSS, HTML5 Canvas, and ONNX Runtime Web**. VisionFlow supports both **Classical Computer Vision** (adaptive single-Gaussian background subtraction) and **Deep Learning Vehicle Intelligence** (pretrained **YOLOX-Tiny ONNX** running locally in the browser with WebGPU/WASM fallback), sharing a single Hungarian multi-object tracker, directional line-crossing counter, and side-by-side **Comparison Lab**.

Uploaded video processing is the default input mode; webcam access is strictly optional and only requested when the user explicitly clicks **Enable Webcam**.

## Key Capabilities

### Method A — Classical CV Pipeline
- **Automatic Day / Night Scene Analysis (`sceneAnalyzer.ts`)**: Evaluates mean grayscale luminance (`> 60` selects `DAY`, otherwise `NIGHT`) and applies matching ROI and detection presets, with manual override.
- **Adaptive Single-Gaussian Background Subtraction (`detector.ts`, `ClassicalVehicleDetector.ts`)**: Browser-native running mean-and-variance foreground segmentation (explicitly **not** OpenCV MOG2) with shadow suppression, damped foreground adaptation, 3×3 morphological opening/closing, and zero steady-state per-frame typed-array allocations. Objects are labeled honestly as `'Moving Object'`.
- **Separated Road Occupancy & Motion Index (`densityEstimator.ts`)**:
  - **Road Occupancy (%)**: Foreground-mask pixel ratio inside the ROI (`Free < 6%`, `Moderate 6–20%`, `Heavy ≥ 20%`).
  - **Motion Index**: Dimensionless rolling 10-frame spatial-temporal intensity-gradient magnitude inside the ROI (explicitly **not** Farnebäck optical flow).

### Method B — YOLOX Deep Learning Detection
- **Local In-Browser ONNX Runtime Web (`YOLOXVehicleDetector.ts`, `modelManager.ts`)**: Runs a verified **Apache-2.0 YOLOX-Tiny (`416×416`)** ONNX checkpoint directly in the browser using **WebGPU** when supported or **WASM CPU** fallback — no external detection APIs, no simulated detections.
- **Verified Preprocessing & Postprocessing (`preprocessing.ts`, `postprocessing.ts`, `nms.ts`)**: Full-resolution `1280×720` top-left `114`-padded BGR `[0, 255]` letterboxing, raw grid/stride `[8, 16, 32]` decoding, `obj_conf × class_prob` scoring, COCO vehicle class filtering (`Bicycle`, `Car`, `Motorcycle`, `Bus`, `Truck`), and class-aware NMS.
- **Model Integrity & Lifecycle**: Pinned to an immutable HuggingFace commit SHA with SHA-256 checksum verification, browser Cache API storage, download progress bar, cancellation, retry, and local `.onnx` file loading fallback.
- **Asynchronous Non-Overlapping Execution**: Latest-frame-wins inference keeps video playback and UI controls responsive while discarding stale results on detector/source switch or seek.

### Shared Tracking, Counting & Comparison Lab
- **Global Hungarian Multi-Object Tracking (`tracker.ts`, `hungarian.ts`)**: Constant-velocity linear motion prediction, IoU + Euclidean distance cost gating, exact Kuhn-Munkres 1-to-1 assignment, `tentative → confirmed → deleted` lifecycle, and confidence-weighted exponentially decayed class stability voting for YOLOX tracks.
- **Directional & Class-Wise Line Crossing (`vehicleCounter.ts`)**: Signed perpendicular distance transitions across horizontal or vertical counting lines, bidirectional counts (`down`/`up` or `right`/`left`), per-class totals, duplicate prevention, and complete per-track memory pruning.
- **Comparison Lab (`ComparisonLabPanel.tsx`, `comparisonLab.ts`)**: Capture Classical CV and YOLOX AI runs on the same video, ROI, and counting line; inspect side-by-side latency/FPS/output metrics, charts, operational findings, and export CSV. Clearly labeled as an operational comparison (not a ground-truth accuracy evaluation).
- **Reliable Video Input & Opt-In Webcam (`videoValidator.ts`, `webcamState.ts`)**: File size/MIME validation, metadata extraction, seek CV reset, clean end-of-video restart, safe Object URL revocation, and strictly opt-in webcam stream management.

## Model Attribution & License

- **Checkpoint**: `yolox_tiny.onnx` (`416×416`, 19.28 MB, SHA-256 `427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7`)
- **Upstream Project**: [Megvii-BaseDetection/YOLOX](https://github.com/Megvii-BaseDetection/YOLOX)
- **ONNX Host**: [Heliosoph/yolox-onnx](https://huggingface.co/Heliosoph/yolox-onnx) (commit `9206d80cbad9ed54986edeff8d7457eb5333882a`)
- **License**: **Apache-2.0**

Weights are downloaded on demand at runtime and are not committed to the repository. See [`docs/yolox-integration.md`](docs/yolox-integration.md) and [`docs/model-benchmark.md`](docs/model-benchmark.md) for architecture details and measured benchmarks.

## Browser Support & Troubleshooting

- **WebGPU**: Supported in modern Chromium-based browsers (Chrome/Edge 113+) with compatible GPU drivers. Automatically falls back to **WASM CPU** when WebGPU is unavailable or disabled.
- **Offline / Restricted Networks**: If remote weight download from HuggingFace is blocked by firewall/CORS, use the **Load Local .onnx** button in the YOLOX Inspector panel to select a compatible YOLOX ONNX checkpoint locally, or switch back to **Classical CV** at any time.
- **Synthetic Samples vs Real Footage**: The built-in Night/Day/Rush Hour traffic simulators render stylized geometric vehicles intended for Classical CV motion/tracking testing. Use real uploaded road traffic footage (`.mp4` / `.webm`) to evaluate pretrained COCO YOLOX-Tiny detection quality.

## Project Structure

```text
docs/
├── yolox-integration.md      # YOLOX architecture, manifest, math, and runtime notes
└── model-benchmark.md        # Real measured inference & pipeline benchmarks
src/
├── core/
│   ├── detection/
│   │   ├── VehicleDetector.ts          # Unified detector interface & runtime config
│   │   ├── ClassicalVehicleDetector.ts # Adapter over adaptive single-Gaussian detector
│   │   ├── YOLOXVehicleDetector.ts     # End-to-end ONNX Runtime Web YOLOX detector
│   │   ├── modelManifest.ts            # Pinned Apache-2.0 manifest & SHA-256 verifier
│   │   ├── modelManager.ts             # Download, cache, WebGPU/WASM session lifecycle
│   │   ├── preprocessing.ts            # Letterbox 114, BGR [0,255], NCHW packing
│   │   ├── postprocessing.ts           # Raw grid/stride decoding & ROI filtering
│   │   ├── nms.ts                      # Class-aware Non-Maximum Suppression
│   │   └── cocoClasses.ts              # Verified COCO 80-class & vehicle ID mappings
│   ├── config.ts             # Day/Night presets, ROI/line defaults, AppState
│   ├── sceneAnalyzer.ts      # Frame brightness classification (DAY vs NIGHT)
│   ├── detector.ts           # Adaptive single-Gaussian background subtractor
│   ├── hungarian.ts          # Exact O(n^3) Kuhn-Munkres 1-to-1 assignment solver
│   ├── tracker.ts            # MultiObjectTracker + class voting + ConstantVelocityPredictor
│   ├── vehicleCounter.ts     # Directional & class-wise line-crossing counter
│   ├── densityEstimator.ts   # Separate Road Occupancy (%) and Motion Index
│   ├── videoValidator.ts     # File validation, media error classification & state machine
│   ├── perfMonitor.ts        # Processing FPS, Frame Pipeline Latency & YOLOX stages
│   ├── comparisonLab.ts      # Side-by-side run records, CSV builder & honest findings
│   ├── webcamState.ts        # Opt-in webcam error handling & MediaStream cleanup
│   ├── trafficSimulator.ts   # Built-in Night, Day, and Rush Hour highway samples
│   └── pipeline.test.ts      # Deterministic offline test suite (node:test via tsx)
├── utils/
│   └── uiDraw.ts             # Canvas renderer (class-colored YOLOX & Classical overlays)
├── components/
│   ├── TopBar.tsx            # Navigation header (Live, Parameters, Event Log, Comparison Lab)
│   ├── MetricsBar.tsx        # Counts, class breakdown, honest Occupancy, runtime metrics
│   ├── PipelineControls.tsx  # Playback, Classical/YOLOX switcher, source & layer toggles
│   ├── InspectorSidebar.tsx  # YOLOX model status/config, geometry, timings, Event Log
│   ├── ComparisonLabPanel.tsx # Side-by-side table, SVG charts, findings & CSV export
│   └── ViewportPromptOverlay.tsx # Uploaded-video default dropzone & opt-in webcam prompt
└── App.tsx                   # Dual synchronous Classical CV & async YOLOX orchestration
```

## Local Commands

```bash
npm install
npm run dev      # Starts Vite dev server on http://localhost:3000
npm run test     # Runs deterministic CV + YOLOX test suite (node:test via tsx)
npm run lint     # Type-checks the project with tsc --noEmit
npm run build    # Builds production bundle (including /ort-wasm/ assets) via Vite
```

# VisionFlow 2.0 — Model & Pipeline Benchmark Report

This document records **actual measured performance** of VisionFlow's two detection pipelines—**Classical CV** (Adaptive Single-Gaussian Background Subtractor) and **YOLOX AI** (`yolox_tiny.onnx` via `onnxruntime-web`)—executed inside a real headless Chromium browser against real photographic video input.

> **Disclaimer**: These measurements represent operational runtime performance and output comparison on a single test clip in a headless CPU-only Linux container. They are **not** a ground-truth object detection accuracy (mAP / precision / recall) benchmark, and no unmeasured WebGPU or desktop GPU numbers are claimed or extrapolated.

---

## 1. Test Environment

| Property | Value |
| --- | --- |
| **Runtime** | Headless Chromium (via `playwright-cli`) |
| **OS / Kernel** | Linux `4.19.0` (gVisor sandbox, `x86_64`) |
| **CPU Allocation** | 4 vCPUs (software rendering & decoding; no hardware GPU) |
| **WebGPU Availability** | Unavailable (`navigator.gpu.requestAdapter()` returned `null`) |
| **Cross-Origin Isolation** | `crossOriginIsolated = false` (single-threaded WASM SIMD) |
| **ONNX Runtime Web** | `onnxruntime-web` `^1.31.1` (local `/ort-wasm/` SIMD WASM assets) |
| **Active Execution Providers** | Classical CV: `canvas-cpu` · YOLOX AI: `WASM CPU` (1 thread) |
| **Test Video** | `real_vehicles_test.webm` (`1280×720`, 30 FPS VP8, 5.0 s, generated via `ffmpeg` panning across Megvii's Apache-2.0 photographic reference scene containing a bicycle, a truck, and a dog) |

---

## 2. Verified Model Metadata

| Property | Value |
| --- | --- |
| **Model** | `YOLOX-Tiny` (`yolox_tiny.onnx`) |
| **Upstream Architecture & Weights** | `Megvii-BaseDetection/YOLOX` |
| **License** | Apache-2.0 |
| **Pinned Source** | `https://huggingface.co/Heliosoph/yolox-onnx/resolve/9206d80cbad9ed54986edeff8d7457eb5333882a/yolox_tiny.onnx` |
| **File Size** | `20,219,662` bytes (~19.28 MB) |
| **Verified SHA-256** | `427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7` |
| **Input Tensor** | `images`, `float32`, `[1, 3, 416, 416]` (NCHW, BGR channel order, raw `[0, 255]`, top-left `114`-padded letterbox) |
| **Output Tensor** | `output`, `float32`, `[1, 3549, 85]` (raw stride grids `[8, 16, 32]`, 4 box values + 1 objectness + 80 COCO classes) |
| **Filtered Vehicle Classes** | COCO IDs `1` (Bicycle), `2` (Car), `3` (Motorcycle), `5` (Bus), `7` (Truck) |

---

## 3. Side-by-Side Pipeline Measurements

Both pipelines processed the same uploaded `1280×720` `real_vehicles_test.webm` video in the live browser application (`http://localhost:3000`) and were recorded directly through VisionFlow's Comparison Lab.

| Metric | Classical CV (`canvas-cpu`) | YOLOX-Tiny (`416×416`, `WASM CPU`) |
| --- | ---: | ---: |
| **Model Cold Init Time** *(download + SHA-256 + ORT compile)* | `0 ms` | `7,240 – 9,637 ms` *(9,637 ms on recorded run)* |
| **Processed Frames Captured** | `21` | `8` |
| **Processing FPS** | **`6.4 FPS`** | **`1.6 FPS`** |
| **Avg Frame Pipeline Latency** | **`189.0 ms`** | **`757.4 ms`** |
| **p95 Frame Pipeline Latency** | **`371.9 ms`** | **`1,394.1 ms`** |
| **Estimated Dropped / Skipped Frames** | `114` | `139` |
| **Total Detections** | `9` | `8` |
| **Counted Line Crossings** | `0` | **`1`** (`Bicycle ↑ up`, `85%` peak conf) |
| **Avg Road Occupancy (ROI)** | `86.7%` | `N/A` *(not computed in YOLOX mode)* |
| **Non-Vehicle Filtering (Dog in Scene)** | Not applicable (motion blob only) | **Filtered out** (0 false detections on dog) |

---

## 4. Per-Stage Latency Breakdown (Measured Averages)

All timings are measured per processed frame via `performance.now()` inside `PipelinePerfMonitor` (pre-allocated `Float64Array` ring buffers):

### Classical CV (`canvas-cpu`)
| Stage | Avg Time (ms) | Notes |
| --- | ---: | --- |
| **Capture** (`drawImage` + `getImageData`) | `182.3 ms` | Dominated by software VP8 decode & CPU canvas readback in headless Chromium |
| **Detection** (Adaptive Single-Gaussian BG Subtractor) | `4.2 ms` | Downscaled analysis buffer |
| **Tracking** (Hungarian IoU + Centroid Assignment) | `0.2 ms` | Global one-to-one matching |
| **Analytics** (Line Crossing + Occupancy + Motion Index) | `2.1 ms` | ROI mask + directional crossing |
| **Rendering** (Canvas Overlay) | `0.2 ms` | Full-frame `1280×720` overlay |
| **Total Frame Pipeline Latency (Avg / p95)** | **`189.0 / 371.9 ms`** | |

### YOLOX-Tiny (`WASM CPU`, 1-thread SIMD)
| Stage | Avg Time (ms) | Notes |
| --- | ---: | --- |
| **Preprocess** (`416×416` letterbox + BGR NCHW `Float32Array`) | `15.4 ms` | Reusable offscreen canvas & tensor buffer |
| **ONNX Inference** (`session.run`) | `528.9 ms` | Single-threaded SIMD WASM in gVisor container |
| **Postprocess** (grid/stride decode + vehicle filter + class-aware NMS) | `0.7 ms` | Precomputed 3549-anchor stride table |
| **Tracking** (Hungarian Assignment + Decayed Class Voting) | `0.1 ms` | Confidence-weighted class stabilization |
| **Rendering** (Canvas Overlay) | `0.9 ms` | Class-colored boxes, trails, HUD |
| **Total Frame Pipeline Latency (Avg / p95)** | **`757.4 / 1,394.1 ms`** | Includes video frame capture overhead |

---

## 5. Key Operational Observations

1. **Moving Camera vs. Stationary Background Assumption**:
   - Because `real_vehicles_test.webm` simulates a panning camera across a real photograph, the Classical CV adaptive single-Gaussian background subtractor treats large portions of the shifting scene as foreground (`86.7%` ROI occupancy) and failed to isolate the bicycle as a clean crossing track (`0` counted crossings).
   - YOLOX-Tiny operates per-frame on object appearance rather than background differencing: it placed a tight bounding box on the real bicycle (`Bicycle`, `51%–85%` confidence), tracked it smoothly across the horizontal counting line (`1` crossing `↑ up`), and completely ignored the dog standing directly in front of the bicycle.

2. **Container CPU Bottlenecks vs. Expected Desktop Hardware**:
   - In this headless Linux container, there is no hardware GPU (`WebGPU` unavailable) and no `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` headers (`crossOriginIsolated = false`), restricting `onnxruntime-web` to single-threaded WASM SIMD (`528.9 ms` inference).
   - Software VP8 decoding + `getImageData` also consumed `182.3 ms/frame` even in Classical CV mode.
   - On desktop browsers with WebGPU or multi-threaded WASM enabled, inference and canvas capture latencies are expected to be lower, though exact numbers depend on local GPU/CPU hardware and are intentionally not guessed here.

3. **Non-Overlapping Async Inference Protection**:
   - Because YOLOX inference (`~529 ms`) exceeds the 30 FPS frame interval (`33.3 ms`), VisionFlow's `inferenceInFlightRef` guard skips intermediate video frames while inference is active instead of queuing frames and causing unbounded memory growth or UI freezes.
   - Users on CPU-only devices can also increase **Frame Sampling** (every 2nd or 3rd frame) or adjust confidence thresholds in the Inspector without reloading the ONNX session.

# VisionFlow — Traffic Analytics

A real-time browser-based computer vision traffic analytics application built with **React, TypeScript, Vite, and HTML5 Canvas**. Uploaded video processing is the default input mode, while webcam access is completely optional and strictly opt-in.

## Computer Vision Pipeline

- **Automatic Day / Night Scene Analysis (`sceneAnalyzer.ts`)**: Evaluates mean grayscale luminance (`> 60` selects `DAY`, otherwise `NIGHT`) and applies matching ROI and detection presets, with optional manual override.
- **Adaptive Single-Gaussian Background Subtraction (`detector.ts`)**: Browser-native running mean-and-variance background model (explicitly an adaptive single-Gaussian approximation, **not** OpenCV MOG2) with chromaticity + luminance-ratio shadow suppression, damped foreground adaptation, 3×3 morphological opening/closing, zero per-frame typed-array reallocations in steady state, and area/aspect-ratio contour filtering.
- **Global Hungarian Multi-Object Tracking (`tracker.ts`, `hungarian.ts`)**: Combines a modular constant-velocity linear motion predictor (`TrackMotionPredictor` interface, ready for a future state-covariance Kalman filter), combined IoU + Euclidean distance cost gating, exact 1-to-1 Kuhn-Munkres Hungarian assignment, `tentative → confirmed → deleted` track lifecycle management, coasting across temporary disappearances, and bounded trajectory history.
- **Genuine Directional Line-Crossing Counter (`vehicleCounter.ts`)**: Computes signed perpendicular distance from horizontal or vertical counting lines, detects genuine side transitions in both directions (`down`/`up` or `right`/`left`), ignores tracks spawning beyond the line, prevents duplicate counts per track ID, and prunes expired tracks.
- **Separated Road Occupancy & Motion Index (`densityEstimator.ts`)**:
  - **Road Occupancy (%)**: Percentage of ROI pixels classified as foreground in the cleaned binary mask (`Free < 6%`, `Moderate 6–20%`, `Heavy ≥ 20%`).
  - **Motion Index**: Dimensionless rolling 10-frame spatial-temporal intensity-gradient normal-flow magnitude inside the ROI (explicitly **not** Farnebäck optical flow, and kept separate from Road Occupancy).
- **Reliable Video Input & Optional Webcam (`videoValidator.ts`, `webcamState.ts`)**: Validates file size and format before creating Object URLs, extracts video metadata, handles corrupt streams / unsupported codecs, resets background & motion state on seek, supports clean end-of-video restart, revokes Object URLs on cleanup, and keeps webcam access strictly opt-in with clean track release.
- **Frame Pipeline Latency & Performance Instrumentation (`perfMonitor.ts`)**: Tracks actual Processing FPS, full Frame Pipeline Latency (avg & p95 ms), estimated dropped frames, and per-stage timings (capture, detection, tracking, analytics, rendering).

## Project Structure

```text
src/
├── core/
│   ├── config.ts            # Day/Night presets, ROI/line defaults, AppState
│   ├── sceneAnalyzer.ts     # Frame brightness classification (DAY vs NIGHT)
│   ├── detector.ts          # Adaptive single-Gaussian background subtractor
│   ├── hungarian.ts         # Exact O(n^3) Kuhn-Munkres 1-to-1 assignment solver
│   ├── tracker.ts           # MultiObjectTracker + ConstantVelocityPredictor
│   ├── vehicleCounter.ts    # Genuine directional line-crossing VehicleCounter
│   ├── densityEstimator.ts  # Separate Road Occupancy (%) and Motion Index
│   ├── videoValidator.ts    # File validation, media error classification & state machine
│   ├── perfMonitor.ts       # Real Processing FPS, avg ms, p95 ms, frame-drop monitor
│   ├── webcamState.ts       # Opt-in webcam error handling & MediaStream cleanup
│   ├── trafficSimulator.ts  # Built-in Night, Day, and Rush Hour highway samples
│   └── pipeline.test.ts     # Deterministic offline engineering test suite (node:test)
├── utils/
│   └── uiDraw.ts            # Canvas renderer (boxes, H/V line, FG mask, trails, HUD)
├── components/
│   ├── TopBar.tsx           # Navigation header & video file upload trigger
│   ├── MetricsBar.tsx       # Count (with directions), Road Occupancy, Motion Index, Mode, Tracks
│   ├── PipelineControls.tsx # Playback, Restart, source switcher, metadata & layer toggles
│   ├── ViewportPromptOverlay.tsx # Uploaded-video default dropzone & opt-in webcam prompt
│   └── InspectorSidebar.tsx # Geometry/segmentation controls, measured throughput & CSV log
└── App.tsx                  # Real-time 30 FPS pipeline orchestration
```

## Local Commands

```bash
npm install
npm run dev      # Starts Vite dev server on http://localhost:3000
npm run test     # Runs deterministic CV unit test suite (node:test via tsx)
npm run lint     # Type-checks the project with tsc --noEmit
npm run build    # Builds production bundle via Vite
```

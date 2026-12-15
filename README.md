# VisionFlow — Traffic Analytics

A real-time browser-based computer vision pipeline built with **React, TypeScript, Vite, and HTML5 Canvas**, migrated from the Python/OpenCV VisionFlow architecture. It performs adaptive Day/Night scene analysis, MOG2-style background subtraction, morphological noise filtering, Euclidean multi-object tracking, line-crossing vehicle counting, and optical-flow traffic density estimation directly in the browser.

## Features

- **Automatic Day / Night Scene Analysis**: Evaluates mean grayscale luminance (`> 60` selects `DAY`, otherwise `NIGHT`) and applies matching ROI and variance parameters, with optional manual override.
- **Adaptive Background Subtraction & Contour Detection**: Segments moving vehicles inside the configurable Region of Interest (`ROI`) using a running Gaussian background model, morphological opening/closing, and area/aspect-ratio contour filtering.
- **Euclidean Multi-Object Tracking (`EuclideanDistTracker`)**: Persists numeric track IDs and frame lifetimes across consecutive frames, counting vehicles once when `life >= 3` and centroid crosses `line_y`.
- **Optical-Flow Traffic Density**: Computes rolling 10-frame spatial-temporal gradient motion density inside the ROI with a live sparkline readout.
- **Multiple Video Inputs**: Built-in deterministic **Night Highway**, **Day Highway**, and **Rush Hour** traffic feeds, plus local video file upload (`.mp4`, `.webm`, `.mov`) and live webcam support.
- **Live Visualization Layers & Export**: Toggle bounding boxes, ROI & counting line, live foreground mask, trajectory trails, and classic HUD overlay, or export counted vehicle crossings to CSV.

## Project Structure

```text
src/
├── core/
│   ├── config.ts            # Day/Night presets, ROI/line defaults, AppState
│   ├── sceneAnalyzer.ts     # Frame brightness classification (DAY vs NIGHT)
│   ├── detector.ts          # Adaptive background subtraction & contour extraction
│   ├── tracker.ts           # EuclideanDistTracker & VehicleCounter
│   ├── densityEstimator.ts  # 10-frame rolling optical-flow motion density
│   ├── trafficSimulator.ts  # Built-in Night, Day, and Rush Hour highway streams
│   └── pipeline.test.ts     # Unit tests (node:test via tsx)
├── utils/
│   └── uiDraw.ts            # Canvas annotation renderer (boxes, ROI, FG mask, HUD)
├── components/
│   ├── TopBar.tsx           # Navigation header & video file upload trigger
│   ├── MetricsBar.tsx       # Live count, scene mode, density sparkline, active tracks
│   ├── PipelineControls.tsx # Start/Pause/Resume, Step, Reset, source & overlay toggles
│   └── InspectorSidebar.tsx # Real-time CV parameter sliders & CSV event log
└── App.tsx                  # Real-time 30 FPS pipeline orchestration
```

## Scripts

```bash
npm install
npm run dev      # Starts Vite dev server on http://0.0.0.0:3000
npm run test     # Runs core CV unit tests via tsx --test
npm run lint     # Type-checks the project with tsc --noEmit
npm run build    # Builds production bundle
```

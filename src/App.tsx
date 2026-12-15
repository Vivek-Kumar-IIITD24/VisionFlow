import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ANALYSIS_HEIGHT,
  ANALYSIS_WIDTH,
  AppState,
  NIGHT_SETTINGS,
  PROCESS_HEIGHT,
  PROCESS_WIDTH,
  getPresetSettings,
  type SceneMode,
  type SceneModeOverride,
  type SceneSettings,
  type VideoSourceId,
} from './core/config';
import { analyzeScene } from './core/sceneAnalyzer';
import { AdaptiveGaussianBackgroundSubtractor } from './core/detector';
import {
  MultiObjectTracker,
  VehicleCounter,
  type CountedVehicleEvent,
  type CountingLineConfig,
  type TrackedBox,
} from './core/tracker';
import {
  MotionAndOccupancyAnalyzer,
  type OccupancyLevel,
} from './core/densityEstimator';
import {
  HighwayTrafficSimulator,
  type SyntheticScenario,
} from './core/trafficSimulator';
import {
  classifyCameraError,
  stopMediaStream,
  type WebcamErrorInfo,
  type WebcamStatus,
} from './core/webcamState';
import {
  classifyVideoMediaError,
  createInitialVideoInputState,
  extractVideoMetadata,
  transitionVideoState,
  validateVideoFile,
  type VideoInputState,
} from './core/videoValidator';
import {
  PipelinePerfMonitor,
  type FrameStageTimings,
  type PerfSnapshot,
} from './core/perfMonitor';
import { drawVisionOverlays, type OverlayOptions } from './utils/uiDraw';
import { TopBar, type InspectorTab } from './components/TopBar';
import { MetricsBar } from './components/MetricsBar';
import { PipelineControls } from './components/PipelineControls';
import { InspectorSidebar } from './components/InspectorSidebar';
import { ViewportPromptOverlay } from './components/ViewportPromptOverlay';

const TARGET_FPS = 30;
const FRAME_INTERVAL_MS = 1000 / TARGET_FPS;

const INITIAL_PERF: PerfSnapshot = {
  processingFps: 0,
  avgFramePipelineMs: 0,
  p95FramePipelineMs: 0,
  lastFramePipelineMs: 0,
  estimatedDroppedFrames: 0,
  totalProcessedFrames: 0,
  budgetMs: Number(FRAME_INTERVAL_MS.toFixed(1)),
  stages: null,
};

export function App() {
  // Core UI state — Uploaded Video is the default input; camera is never requested automatically
  const [appState, setAppState] = useState<AppState>(AppState.Ready);

  const [sourceId, setSourceId] = useState<VideoSourceId>('upload');
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [videoInputState, setVideoInputState] = useState<VideoInputState>(
    createInitialVideoInputState,
  );
  const [streamError, setStreamError] = useState<string | null>(null);
  const [webcamStatus, setWebcamStatus] = useState<WebcamStatus>('idle');
  const [webcamError, setWebcamError] = useState<WebcamErrorInfo | null>(null);

  const [modeOverride, setModeOverride] = useState<SceneModeOverride>('AUTO');
  const [detectedMode, setDetectedMode] = useState<SceneMode>('NIGHT');
  const [brightness, setBrightness] = useState<number>(0);
  const [settings, setSettings] = useState<SceneSettings>({ ...NIGHT_SETTINGS });

  const [vehicleCount, setVehicleCount] = useState<number>(0);
  const [positiveDirCount, setPositiveDirCount] = useState<number>(0);
  const [negativeDirCount, setNegativeDirCount] = useState<number>(0);
  const [avgRoadOccupancyPct, setAvgRoadOccupancyPct] = useState<number>(0);
  const [occupancyLevel, setOccupancyLevel] = useState<OccupancyLevel>('Free');
  const [avgMotionIndex, setAvgMotionIndex] = useState<number>(0);
  const [motionHistory, setMotionHistory] = useState<number[]>([]);
  const [activeTracks, setActiveTracks] = useState<number>(0);
  const [frameIndex, setFrameIndex] = useState<number>(0);
  const [events, setEvents] = useState<CountedVehicleEvent[]>([]);
  const [perfSnapshot, setPerfSnapshot] = useState<PerfSnapshot>(INITIAL_PERF);

  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('parameters');
  const [activeNav, setActiveNav] = useState<'live' | InspectorTab>('live');

  const [overlays, setOverlays] = useState<OverlayOptions>({
    showBoxes: true,
    showRoiAndLine: true,
    showFgMask: false,
    showTrails: true,
    showCanvasHud: false,
  });

  // DOM & Offscreen Canvas Refs
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sourceCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const analysisCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const webcamStreamRef = useRef<MediaStream | null>(null);
  const uploadedUrlRef = useRef<string | null>(null);
  const pendingUploadMetaRef = useRef<{ name: string; size: number } | null>(null);

  // Computer Vision Engine Refs (never re-created on React re-renders)
  const simulatorRef = useRef<HighwayTrafficSimulator>(
    new HighwayTrafficSimulator('night_highway'),
  );
  const detectorRef = useRef<AdaptiveGaussianBackgroundSubtractor>(
    new AdaptiveGaussianBackgroundSubtractor(),
  );
  const trackerRef = useRef<MultiObjectTracker>(new MultiObjectTracker());
  const counterRef = useRef<VehicleCounter>(new VehicleCounter());
  const motionRef = useRef<MotionAndOccupancyAnalyzer>(
    new MotionAndOccupancyAnalyzer(10),
  );
  const perfMonitorRef = useRef<PipelinePerfMonitor>(
    new PipelinePerfMonitor(TARGET_FPS, 60),
  );
  // Pre-allocated scratch object reused each frame to avoid per-frame GC allocations
  const stageTimingsRef = useRef<FrameStageTimings>({
    captureMs: 0,
    detectionMs: 0,
    trackingMs: 0,
    analyticsMs: 0,
    renderingMs: 0,
  });

  // Mutable live pipeline state accessed inside requestAnimationFrame
  const appStateRef = useRef<AppState>(appState);
  const sourceIdRef = useRef<VideoSourceId>(sourceId);
  const settingsRef = useRef<SceneSettings>(settings);
  const modeOverrideRef = useRef<SceneModeOverride>(modeOverride);
  const overlaysRef = useRef<OverlayOptions>(overlays);
  const frameCountRef = useRef<number>(0);
  const lineFlashRef = useRef<number>(0);
  const lastBoxesRef = useRef<TrackedBox[]>([]);
  const lastMaskRef = useRef<{
    mask: Uint8Array | null;
    width: number;
    height: number;
  }>({ mask: null, width: 0, height: 0 });
  const lastOccupancyRef = useRef<number>(0);
  const lastMotionIndexRef = useRef<number>(0);
  const hasAutoConfiguredRef = useRef<boolean>(false);
  const webcamRequestIdRef = useRef<number>(0);

  // Keep refs synced with latest React state
  useEffect(() => {
    appStateRef.current = appState;
  }, [appState]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    modeOverrideRef.current = modeOverride;
  }, [modeOverride]);

  useEffect(() => {
    overlaysRef.current = overlays;
  }, [overlays]);

  const revokeUploadedUrl = useCallback(() => {
    if (uploadedUrlRef.current) {
      URL.revokeObjectURL(uploadedUrlRef.current);
      uploadedUrlRef.current = null;
    }
  }, []);

  const clearDisplayCanvas = useCallback(() => {
    const display = displayCanvasRef.current;
    if (display) {
      const ctx = display.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#070B12';
        ctx.fillRect(0, 0, PROCESS_WIDTH, PROCESS_HEIGHT);
      }
    }
    const src = sourceCanvasRef.current;
    if (src) {
      const ctx = src.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#070B12';
        ctx.fillRect(0, 0, PROCESS_WIDTH, PROCESS_HEIGHT);
      }
    }
  }, []);

  const stopWebcam = useCallback(() => {
    webcamRequestIdRef.current += 1;
    if (webcamStreamRef.current) {
      stopMediaStream(webcamStreamRef.current);
      webcamStreamRef.current = null;
    }
    if (videoElementRef.current && videoElementRef.current.srcObject) {
      videoElementRef.current.pause();
      videoElementRef.current.srcObject = null;
    }
  }, []);

  const ensureOffscreenCanvases = useCallback(() => {
    if (!sourceCanvasRef.current) {
      const c = document.createElement('canvas');
      c.width = PROCESS_WIDTH;
      c.height = PROCESS_HEIGHT;
      sourceCanvasRef.current = c;
    }
    if (!analysisCanvasRef.current) {
      const c = document.createElement('canvas');
      c.width = ANALYSIS_WIDTH;
      c.height = ANALYSIS_HEIGHT;
      analysisCanvasRef.current = c;
    }
  }, []);

  /**
   * Renders the current source frame into sourceCanvas + downscales into
   * analysisCanvas, returning the RGBA ImageData for CV processing.
   */
  const captureSourceFrame = useCallback(
    (advanceSimulation: boolean): Uint8ClampedArray | null => {
      ensureOffscreenCanvases();
      const srcCanvas = sourceCanvasRef.current;
      const anaCanvas = analysisCanvasRef.current;
      if (!srcCanvas || !anaCanvas) return null;

      const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
      const anaCtx = anaCanvas.getContext('2d', { willReadFrequently: true });
      if (!srcCtx || !anaCtx) return null;

      const curSource = sourceIdRef.current;

      if (
        curSource === 'night_highway' ||
        curSource === 'day_highway' ||
        curSource === 'rush_hour'
      ) {
        if (advanceSimulation) {
          simulatorRef.current.step();
        }
        simulatorRef.current.render(srcCtx);
      } else {
        const video = videoElementRef.current;
        if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
          srcCtx.fillStyle = '#0B0F17';
          srcCtx.fillRect(0, 0, PROCESS_WIDTH, PROCESS_HEIGHT);
          return null;
        }
        srcCtx.fillStyle = '#0B0F17';
        srcCtx.fillRect(0, 0, PROCESS_WIDTH, PROCESS_HEIGHT);
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        const scale = Math.min(PROCESS_WIDTH / vw, PROCESS_HEIGHT / vh);
        const dw = vw * scale;
        const dh = vh * scale;
        const dx = (PROCESS_WIDTH - dw) / 2;
        const dy = (PROCESS_HEIGHT - dh) / 2;
        srcCtx.drawImage(video, dx, dy, dw, dh);
      }

      anaCtx.drawImage(srcCanvas, 0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
      return anaCtx.getImageData(0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT).data;
    },
    [ensureOffscreenCanvases],
  );

  /**
   * Draws sourceCanvas + CV overlays onto the visible 1280x720 display canvas.
   */
  const paintDisplayCanvas = useCallback(() => {
    const display = displayCanvasRef.current;
    const srcCanvas = sourceCanvasRef.current;
    if (!display || !srcCanvas) return;

    const ctx = display.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(srcCanvas, 0, 0, PROCESS_WIDTH, PROCESS_HEIGHT);
    drawVisionOverlays({
      ctx,
      settings: settingsRef.current,
      mode: settingsRef.current.mode,
      vehicleCount: counterRef.current.vehicleCount,
      avgRoadOccupancyPct: lastOccupancyRef.current,
      avgMotionIndex: lastMotionIndexRef.current,
      appState: appStateRef.current,
      boxes: lastBoxesRef.current,
      trails: trackerRef.current.trails,
      lineFlashFrames: lineFlashRef.current,
      roiMask: lastMaskRef.current.mask,
      maskWidth: lastMaskRef.current.width,
      maskHeight: lastMaskRef.current.height,
      options: overlaysRef.current,
    });
  }, []);

  /**
   * Processes a single frame end-to-end and records Frame Pipeline Latency
   * (broken down into capture, detection, tracking, analytics, and rendering)
   * plus Processing FPS in PipelinePerfMonitor.
   */
  const processSingleFrame = useCallback(
    (advanceSource: boolean, forceSyncUi = false) => {
      const t0 = performance.now();
      const rgba = captureSourceFrame(advanceSource);
      const tCaptureEnd = performance.now();

      if (!rgba) {
        paintDisplayCanvas();
        return;
      }

      // Auto-configure Day/Night scene profile from the first frame of a stream
      if (!hasAutoConfiguredRef.current) {
        hasAutoConfiguredRef.current = true;
        const analysis = analyzeScene(rgba, modeOverrideRef.current);
        setBrightness(analysis.brightness);
        setDetectedMode(analysis.detectedMode);
        settingsRef.current = analysis.settings;
        setSettings(analysis.settings);
      }

      if (advanceSource) {
        frameCountRef.current += 1;
        const activeSettings = settingsRef.current;

        // 1. Adaptive single-Gaussian background subtraction + morphology + connected components
        const tDetStart = performance.now();
        const detOut = detectorRef.current.detect(
          rgba,
          ANALYSIS_WIDTH,
          ANALYSIS_HEIGHT,
          activeSettings,
          PROCESS_WIDTH,
          PROCESS_HEIGHT,
        );
        const tDetEnd = performance.now();

        lastMaskRef.current = {
          mask: detOut.roiMask,
          width: detOut.roiWidth,
          height: detOut.roiHeight,
        };

        // 2. Multi-object tracking (constant-velocity prediction + IoU/distance Hungarian assignment)
        const trackedRaw = trackerRef.current.update(
          detOut.detections,
          activeSettings.maxTrackDistance,
        );
        const tTrackEnd = performance.now();

        // 3. Analytics: directional line-crossing evaluation + Road Occupancy (%) & Motion Index
        const roiY1 = Math.round(PROCESS_HEIGHT * activeSettings.roiStart);
        const lineConfig: CountingLineConfig = {
          orientation: activeSettings.lineOrientation,
          position:
            activeSettings.lineOrientation === 'horizontal'
              ? Math.round(PROCESS_HEIGHT * activeSettings.lineRatio)
              : Math.round(PROCESS_WIDTH * activeSettings.lineRatio),
        };
        const evalResult = counterRef.current.evaluate(
          trackedRaw,
          roiY1,
          lineConfig,
          frameCountRef.current,
          activeSettings.mode,
          trackerRef.current.getActiveTrackIds(),
        );

        lastBoxesRef.current = evalResult.boxes;

        if (evalResult.lineCrossed) {
          lineFlashRef.current = 8;
        } else if (lineFlashRef.current > 0) {
          lineFlashRef.current -= 1;
        }

        const metrics = motionRef.current.update(
          detOut.roiGray,
          detOut.roiWidth,
          detOut.roiHeight,
          detOut.roiMask,
          detOut.foregroundPixelCount,
        );
        lastOccupancyRef.current = metrics.avgRoadOccupancyPct;
        lastMotionIndexRef.current = metrics.avgMotionIndex;
        const tAnalyticsEnd = performance.now();

        // 4. Canvas overlay rendering
        paintDisplayCanvas();
        const tRenderEnd = performance.now();

        const stages = stageTimingsRef.current;
        stages.captureMs = tCaptureEnd - t0;
        stages.detectionMs = tDetEnd - tDetStart;
        stages.trackingMs = tTrackEnd - tDetEnd;
        stages.analyticsMs = tAnalyticsEnd - tTrackEnd;
        stages.renderingMs = tRenderEnd - tAnalyticsEnd;

        perfMonitorRef.current.recordFrame(
          tRenderEnd - t0,
          tRenderEnd,
          stages,
        );

        // Sync React telemetry (immediately on count change or every 3 frames)
        if (
          forceSyncUi ||
          evalResult.newlyCounted.length > 0 ||
          frameCountRef.current % 3 === 0
        ) {
          setVehicleCount(evalResult.vehicleCount);
          setPositiveDirCount(evalResult.positiveDirectionCount);
          setNegativeDirCount(evalResult.negativeDirectionCount);
          setAvgRoadOccupancyPct(metrics.avgRoadOccupancyPct);
          setOccupancyLevel(metrics.occupancyLevel);
          setAvgMotionIndex(metrics.avgMotionIndex);
          setMotionHistory(metrics.motionHistory);
          setActiveTracks(evalResult.boxes.length);
          setFrameIndex(frameCountRef.current);
          setPerfSnapshot(perfMonitorRef.current.getSnapshot(tRenderEnd));
          if (evalResult.newlyCounted.length > 0) {
            setEvents((prev) =>
              [...evalResult.newlyCounted, ...prev].slice(0, 120),
            );
          }
        }
        return;
      }

      paintDisplayCanvas();
    },
    [captureSourceFrame, paintDisplayCanvas],
  );

  /**
   * Resets CV state, counts, and background model while preserving selected source.
   */
  const resetPipelineState = useCallback(
    (nextState: AppState = AppState.Ready, reconfigureScene = true) => {
      detectorRef.current.reset();
      trackerRef.current.reset();
      counterRef.current.reset();
      motionRef.current.reset();
      perfMonitorRef.current.reset();
      frameCountRef.current = 0;
      lineFlashRef.current = 0;
      lastBoxesRef.current = [];
      lastMaskRef.current = { mask: null, width: 0, height: 0 };
      lastOccupancyRef.current = 0;
      lastMotionIndexRef.current = 0;
      if (reconfigureScene) {
        hasAutoConfiguredRef.current = false;
      }

      setVehicleCount(0);
      setPositiveDirCount(0);
      setNegativeDirCount(0);
      setAvgRoadOccupancyPct(0);
      setOccupancyLevel('Free');
      setAvgMotionIndex(0);
      setMotionHistory([]);
      setActiveTracks(0);
      setFrameIndex(0);
      setEvents([]);
      setPerfSnapshot(INITIAL_PERF);
      setAppState(nextState);
      appStateRef.current = nextState;

      const curSource = sourceIdRef.current;
      if (
        curSource === 'night_highway' ||
        curSource === 'day_highway' ||
        curSource === 'rush_hour'
      ) {
        simulatorRef.current.reset();
        const rgba = captureSourceFrame(false);
        if (rgba) {
          if (reconfigureScene) {
            hasAutoConfiguredRef.current = true;
            const analysis = analyzeScene(rgba, modeOverrideRef.current);
            setBrightness(analysis.brightness);
            setDetectedMode(analysis.detectedMode);
            settingsRef.current = analysis.settings;
            setSettings(analysis.settings);
          }
          detectorRef.current.detect(
            rgba,
            ANALYSIS_WIDTH,
            ANALYSIS_HEIGHT,
            settingsRef.current,
            PROCESS_WIDTH,
            PROCESS_HEIGHT,
          );
        }
        paintDisplayCanvas();
      } else if (curSource === 'upload' && videoElementRef.current) {
        videoElementRef.current.pause();
        if (uploadedUrlRef.current) {
          if (videoElementRef.current.src !== uploadedUrlRef.current) {
            videoElementRef.current.srcObject = null;
            videoElementRef.current.src = uploadedUrlRef.current;
            videoElementRef.current.load();
          } else {
            videoElementRef.current.currentTime = 0;
          }
        } else {
          clearDisplayCanvas();
        }
      } else {
        clearDisplayCanvas();
      }
    },
    [captureSourceFrame, clearDisplayCanvas, paintDisplayCanvas],
  );

  // Initial mount: stay in Uploaded Video default mode without touching camera permissions
  useEffect(() => {
    clearDisplayCanvas();
    return () => {
      stopWebcam();
      revokeUploadedUrl();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-paint static frame immediately when overlays or settings change while paused/ready
  useEffect(() => {
    if (appState !== AppState.Running) {
      if (
        sourceId === 'night_highway' ||
        sourceId === 'day_highway' ||
        sourceId === 'rush_hour' ||
        (sourceId === 'upload' && Boolean(uploadedFileName)) ||
        (sourceId === 'webcam' && webcamStatus === 'active')
      ) {
        paintDisplayCanvas();
      }
    }
  }, [overlays, settings, appState, sourceId, uploadedFileName, webcamStatus, paintDisplayCanvas]);

  // Main requestAnimationFrame processing loop (throttled to ~30fps)
  useEffect(() => {
    let rafId = 0;
    let lastTick = 0;

    const loop = (timestamp: number) => {
      if (appStateRef.current === AppState.Running) {
        if (timestamp - lastTick >= FRAME_INTERVAL_MS - 1) {
          lastTick = timestamp;
          processSingleFrame(true, false);
        }
      }
      rafId = window.requestAnimationFrame(loop);
    };

    rafId = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(rafId);
  }, [processSingleFrame]);

  // Sync HTML5 <video> play/pause with pipeline state for uploaded/webcam sources
  useEffect(() => {
    const video = videoElementRef.current;
    if (!video) return;
    if (sourceId === 'upload' || sourceId === 'webcam') {
      if (appState === AppState.Running) {
        void video.play().catch(() => {
          // Handled cleanly via user interaction
        });
      } else if (sourceId === 'upload') {
        video.pause();
      }
    }
  }, [appState, sourceId]);

  const handleToggleRun = () => {
    setStreamError(null);
    if (appState === AppState.Running) {
      setAppState(AppState.Paused);
      setVideoInputState((prev) => transitionVideoState(prev, { type: 'PAUSE' }));
    } else {
      // If an uploaded video reached its end, restart cleanly from 0 with fresh CV state
      if (
        sourceId === 'upload' &&
        videoInputState.phase === 'ended' &&
        videoElementRef.current
      ) {
        videoElementRef.current.currentTime = 0;
        setVideoInputState((prev) => transitionVideoState(prev, { type: 'RESTART' }));
        resetPipelineState(AppState.Running, false);
        perfMonitorRef.current.markResumed();
        return;
      }

      perfMonitorRef.current.markResumed();
      setAppState(AppState.Running);
      setVideoInputState((prev) => transitionVideoState(prev, { type: 'PLAY' }));
    }
  };

  const handleStepFrame = () => {
    if (appState === AppState.Running) return;
    if (sourceId === 'upload' && videoElementRef.current) {
      const video = videoElementRef.current;
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      if (duration > 0 && video.currentTime >= duration - 0.02) {
        video.currentTime = 0;
        detectorRef.current.reset();
        motionRef.current.reset();
        setVideoInputState((prev) =>
          transitionVideoState(prev, { type: 'SEEK_COMPLETE', timeSec: 0, wasPlaying: false }),
        );
      } else {
        video.currentTime = Math.min(duration || video.currentTime + 1 / 30, video.currentTime + 1 / 30);
      }
    }
    setAppState(AppState.Paused);
    appStateRef.current = AppState.Paused;
    perfMonitorRef.current.markResumed();
    processSingleFrame(true, true);
  };

  const handleReset = () => {
    setStreamError(null);
    if (sourceId === 'upload' && videoElementRef.current && uploadedUrlRef.current) {
      videoElementRef.current.currentTime = 0;
      setVideoInputState((prev) =>
        prev.metadata
          ? {
              ...prev,
              phase: 'ready',
              currentTimeSec: 0,
              needsCvReset: false,
              errorMessage: null,
            }
          : prev,
      );
    }
    resetPipelineState(AppState.Ready, true);
  };

  const handleSelectSource = (nextSource: VideoSourceId) => {
    setStreamError(null);
    if (sourceIdRef.current === 'webcam' && nextSource !== 'webcam') {
      stopWebcam();
      setWebcamStatus('idle');
      setWebcamError(null);
    }

    sourceIdRef.current = nextSource;
    setSourceId(nextSource);

    if (
      nextSource === 'night_highway' ||
      nextSource === 'day_highway' ||
      nextSource === 'rush_hour'
    ) {
      simulatorRef.current.setScenario(nextSource as SyntheticScenario);
      resetPipelineState(AppState.Ready, true);
      return;
    }

    if (nextSource === 'upload') {
      resetPipelineState(AppState.Ready, true);
      return;
    }

    if (nextSource === 'webcam') {
      stopWebcam();
      setWebcamStatus('idle');
      setWebcamError(null);
      resetPipelineState(AppState.Ready, true);
    }
  };

  /**
   * Explicitly requests camera permission ONLY when the user clicks "Enable Webcam".
   */
  const handleEnableWebcam = async () => {
    setStreamError(null);
    setWebcamError(null);
    stopWebcam();

    const requestId = ++webcamRequestIdRef.current;
    sourceIdRef.current = 'webcam';
    setSourceId('webcam');
    setWebcamStatus('requesting');
    resetPipelineState(AppState.Ready, true);

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Webcam access is unavailable in this browser.');
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });

      if (
        requestId !== webcamRequestIdRef.current ||
        sourceIdRef.current !== 'webcam'
      ) {
        stopMediaStream(stream);
        return;
      }

      webcamStreamRef.current = stream;

      for (const track of stream.getTracks()) {
        track.onended = () => {
          if (webcamStreamRef.current === stream) {
            stopWebcam();
            setWebcamStatus('idle');
            resetPipelineState(AppState.Ready, true);
          }
        };
      }

      if (videoElementRef.current) {
        videoElementRef.current.src = '';
        videoElementRef.current.srcObject = stream;
        await videoElementRef.current.play();
      }

      perfMonitorRef.current.markResumed();
      setWebcamStatus('active');
      setAppState(AppState.Running);
      appStateRef.current = AppState.Running;
    } catch (err) {
      if (requestId !== webcamRequestIdRef.current) {
        return;
      }
      const info = classifyCameraError(err);
      setWebcamError(info);
      setWebcamStatus(info.status);
      setAppState(AppState.Ready);
      appStateRef.current = AppState.Ready;
    }
  };

  const handleStopWebcam = (exitToUpload = false) => {
    stopWebcam();
    setWebcamStatus('idle');
    setWebcamError(null);
    setStreamError(null);

    if (exitToUpload) {
      sourceIdRef.current = 'upload';
      setSourceId('upload');
    }
    resetPipelineState(AppState.Ready, true);
  };

  const handleUploadFile = (file: File) => {
    setStreamError(null);
    stopWebcam();
    setWebcamStatus('idle');
    setWebcamError(null);

    sourceIdRef.current = 'upload';
    setSourceId('upload');

    // Validate file type, extension, and size before creating an Object URL
    const validation = validateVideoFile(file);
    if (!validation.valid) {
      revokeUploadedUrl();
      pendingUploadMetaRef.current = null;
      setUploadedFileName(null);
      setVideoInputState((prev) =>
        transitionVideoState(prev, {
          type: 'VALIDATION_FAILED',
          message: validation.message,
        }),
      );
      resetPipelineState(AppState.Ready, true);
      return;
    }

    revokeUploadedUrl();
    const url = URL.createObjectURL(file);
    uploadedUrlRef.current = url;
    pendingUploadMetaRef.current = { name: file.name, size: file.size };
    setUploadedFileName(file.name);
    setVideoInputState((prev) => transitionVideoState(prev, { type: 'LOAD_START' }));

    resetPipelineState(AppState.Ready, true);

    const video = videoElementRef.current;
    if (video) {
      video.srcObject = null;
      video.src = url;
      video.load();
    }
  };

  const handleChangeModeOverride = (nextOverride: SceneModeOverride) => {
    modeOverrideRef.current = nextOverride;
    setModeOverride(nextOverride);

    const effectiveMode: SceneMode =
      nextOverride === 'AUTO' ? detectedMode : nextOverride;
    const preset = getPresetSettings(effectiveMode);
    settingsRef.current = preset;
    setSettings(preset);
    detectorRef.current.reset();
    motionRef.current.reset();
  };

  const handleUpdateSetting = <K extends keyof SceneSettings>(
    key: K,
    value: SceneSettings[K],
  ) => {
    setSettings((prev) => {
      const next = { ...prev, [key]: value };
      settingsRef.current = next;
      return next;
    });

    if (key === 'lineOrientation') {
      counterRef.current.reset();
      setVehicleCount(0);
      setPositiveDirCount(0);
      setNegativeDirCount(0);
      setEvents([]);
    }
  };

  const handleResetDefaults = () => {
    const preset = getPresetSettings(settings.mode);
    settingsRef.current = preset;
    setSettings(preset);
    detectorRef.current.reset();
    motionRef.current.reset();
  };

  const handleToggleOverlay = (key: keyof OverlayOptions) => {
    setOverlays((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleExportCsv = () => {
    if (events.length === 0) return;
    const header =
      'id,mode,orientation,direction,frame,centroid_x,centroid_y,life_frames,hits,width_px,height_px,time\n';
    const rows = events
      .map(
        (e) =>
          `${e.id},${e.mode},${e.orientation},${e.direction},${e.frame},${e.centroidX},${e.centroidY},${e.life},${e.hits},${e.width},${e.height},${e.timestamp}`,
      )
      .join('\n');
    const blob = new Blob([header + rows], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `visionflow-detections-${settings.mode.toLowerCase()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleSelectSection = (section: 'live' | InspectorTab) => {
    setActiveNav(section);
    if (section === 'parameters' || section === 'detections') {
      setInspectorTab(section);
      const el = document.getElementById('inspector');
      if (el && window.innerWidth < 1024) {
        el.scrollIntoView({ behavior: 'smooth' });
      }
    } else {
      const el = document.getElementById('viewport');
      el?.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const stateName =
    appState === AppState.Running
      ? 'running'
      : appState === AppState.Paused
        ? 'paused'
        : 'ready';

  return (
    <div
      data-state={stateName}
      className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col"
    >
      <TopBar
        activeSection={activeNav}
        onSelectSection={handleSelectSection}
        onUploadFile={handleUploadFile}
      />

      <main className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-3.5 px-4 py-3.5 sm:px-6">
        {/* Top Metrics Strip */}
        <MetricsBar
          vehicleCount={vehicleCount}
          positiveDirectionCount={positiveDirCount}
          negativeDirectionCount={negativeDirCount}
          lineOrientation={settings.lineOrientation}
          sceneMode={settings.mode}
          modeOverride={modeOverride}
          brightness={brightness}
          avgRoadOccupancyPct={avgRoadOccupancyPct}
          occupancyLevel={occupancyLevel}
          avgMotionIndex={avgMotionIndex}
          motionHistory={motionHistory}
          activeTracks={activeTracks}
          frameIndex={frameIndex}
          appState={appState}
        />

        {/* Primary 2-Column Engineering Workspace */}
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_400px]">
          {/* Left Column: Live CV Canvas + Playback & Layer Controls */}
          <section id="viewport" aria-label="Live computer vision viewport" className="flex flex-col gap-3">
            <div className="relative overflow-hidden rounded-xl border border-slate-800/90 bg-slate-950">
              <canvas
                ref={displayCanvasRef}
                width={PROCESS_WIDTH}
                height={PROCESS_HEIGHT}
                data-testid="vision-canvas"
                aria-label="VisionFlow traffic detection and tracking viewport"
                className={`${
                  (sourceId === 'upload' && !uploadedFileName) ||
                  (sourceId === 'webcam' && webcamStatus !== 'active')
                    ? 'hidden sm:block'
                    : 'block'
                } aspect-video w-full h-auto bg-[#070B12]`}
              />

              {/* Hidden HTML5 video source element for uploaded files & webcam */}
              <video
                ref={videoElementRef}
                muted
                playsInline
                onLoadedMetadata={(e) => {
                  if (sourceIdRef.current !== 'upload') return;
                  const video = e.currentTarget;
                  const pending = pendingUploadMetaRef.current;
                  const meta = extractVideoMetadata(
                    video,
                    pending?.name ?? uploadedFileName ?? 'video',
                    pending?.size ?? 0,
                  );
                  const nextState = transitionVideoState(videoInputState, {
                    type: 'METADATA_LOADED',
                    metadata: meta,
                  });
                  setVideoInputState(nextState);
                  if (!meta.validDimensions) {
                    revokeUploadedUrl();
                    pendingUploadMetaRef.current = null;
                    setUploadedFileName(null);
                    clearDisplayCanvas();
                  }
                }}
                onLoadedData={() => {
                  if (sourceIdRef.current === 'upload') {
                    processSingleFrame(false, true);
                  }
                }}
                onSeeked={(e) => {
                  if (sourceIdRef.current !== 'upload') return;
                  // Seeking invalidates background model & temporal motion history
                  detectorRef.current.reset();
                  motionRef.current.reset();
                  perfMonitorRef.current.markResumed();
                  setVideoInputState((prev) =>
                    transitionVideoState(prev, {
                      type: 'SEEK_COMPLETE',
                      timeSec: e.currentTarget.currentTime,
                      wasPlaying: appStateRef.current === AppState.Running,
                    }),
                  );
                  processSingleFrame(false, true);
                }}
                onEnded={() => {
                  if (sourceIdRef.current === 'upload') {
                    setAppState(AppState.Paused);
                    appStateRef.current = AppState.Paused;
                    setVideoInputState((prev) =>
                      transitionVideoState(prev, { type: 'ENDED' }),
                    );
                  }
                }}
                onError={(e) => {
                  if (sourceIdRef.current === 'upload') {
                    const mediaErr = e.currentTarget.error;
                    const classified = classifyVideoMediaError(
                      mediaErr?.code,
                      mediaErr?.message,
                    );
                    revokeUploadedUrl();
                    pendingUploadMetaRef.current = null;
                    setUploadedFileName(null);
                    setAppState(AppState.Ready);
                    appStateRef.current = AppState.Ready;
                    clearDisplayCanvas();
                    setVideoInputState((prev) =>
                      transitionVideoState(prev, {
                        type: 'MEDIA_ERROR',
                        message: classified.message,
                      }),
                    );
                  }
                }}
                className="hidden"
              />

              {/* Uploaded Video default dropzone & explicit opt-in Webcam prompt */}
              <ViewportPromptOverlay
                sourceId={sourceId}
                hasUploadedVideo={Boolean(uploadedFileName)}
                uploadError={videoInputState.errorMessage}
                webcamStatus={webcamStatus}
                webcamError={webcamError}
                onUploadFile={handleUploadFile}
                onSelectSource={handleSelectSource}
                onEnableWebcam={handleEnableWebcam}
                onCancelWebcam={() => handleStopWebcam(true)}
              />

              {/* Runtime error banner if an active stream encounters an issue */}
              {streamError && (
                <div
                  role="alert"
                  className="absolute inset-x-4 bottom-4 flex items-center justify-between gap-4 rounded-lg border border-red-500/40 bg-red-950/90 px-4 py-3 text-sm text-red-100 backdrop-blur-sm"
                >
                  <span>{streamError}</span>
                  <button
                    type="button"
                    onClick={() => handleSelectSource('night_highway')}
                    className="whitespace-nowrap shrink-0 rounded-md bg-red-500/20 px-3 py-1 text-xs font-semibold text-red-100 hover:bg-red-500/30"
                  >
                    Try Night Sample
                  </button>
                </div>
              )}
            </div>

            <PipelineControls
              appState={appState}
              sourceId={sourceId}
              uploadedFileName={uploadedFileName}
              videoMetadata={videoInputState.metadata}
              videoEnded={videoInputState.phase === 'ended'}
              webcamStatus={webcamStatus}
              overlays={overlays}
              onToggleRun={handleToggleRun}
              onStepFrame={handleStepFrame}
              onReset={handleReset}
              onStopWebcam={() => handleStopWebcam(false)}
              onSelectSource={handleSelectSource}
              onToggleOverlay={handleToggleOverlay}
            />
          </section>

          {/* Right Column: Live Parameters & Counted Event Log */}
          <InspectorSidebar
            activeTab={inspectorTab}
            onChangeTab={(tab) => {
              setInspectorTab(tab);
              setActiveNav(tab);
            }}
            settings={settings}
            detectedMode={detectedMode}
            modeOverride={modeOverride}
            onChangeModeOverride={handleChangeModeOverride}
            onUpdateSetting={handleUpdateSetting}
            onResetDefaults={handleResetDefaults}
            events={events}
            onClearEvents={() => setEvents([])}
            onExportCsv={handleExportCsv}
            perf={perfSnapshot}
          />
        </div>
      </main>
    </div>
  );
}

export default App;

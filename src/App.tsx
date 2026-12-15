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
import {
  DEFAULT_YOLOX_CONFIG,
  validateYoloxConfig,
  type DetectionMethod,
  type VehicleDetection,
  type YoloxRuntimeConfig,
} from './core/detection/VehicleDetector';
import { ClassicalVehicleDetector } from './core/detection/ClassicalVehicleDetector';
import { YOLOXVehicleDetector } from './core/detection/YOLOXVehicleDetector';
import type { ModelStateSnapshot } from './core/detection/modelManager';
import {
  createEmptyClassCounts,
  type VehicleClassName,
} from './core/detection/cocoClasses';
import { YOLOX_TINY_MANIFEST } from './core/detection/modelManifest';
import {
  buildComparisonCsv,
  type ComparisonRunRecord,
} from './core/comparisonLab';
import { drawVisionOverlays, type OverlayOptions } from './utils/uiDraw';
import {
  TopBar,
  type InspectorTab,
  type TopBarSection,
} from './components/TopBar';
import { MetricsBar } from './components/MetricsBar';
import { PipelineControls } from './components/PipelineControls';
import { InspectorSidebar } from './components/InspectorSidebar';
import { ViewportPromptOverlay } from './components/ViewportPromptOverlay';
import { ComparisonLabPanel } from './components/ComparisonLabPanel';
import { SessionHistoryPanel } from './components/SessionHistoryPanel';
import {
  SessionSyncManager,
  type SessionStatsSnapshot,
  type StartSessionInput,
  type SyncStateSnapshot,
} from './services/sessionSyncManager';
import {
  buildSessionStatsSnapshot,
  finalizeSessionBeforeDetectorSwitch,
} from './core/sessionStatsBuilder';
import type { BackendSourceType } from './services/sessionService';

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
  yoloxStages: null,
};

const INITIAL_MODEL_STATE: ModelStateSnapshot = {
  status: 'not_loaded',
  modelName: YOLOX_TINY_MANIFEST.name,
  fileSizeBytes: YOLOX_TINY_MANIFEST.fileSizeBytes,
  downloadedBytes: 0,
  downloadProgressPct: null,
  activeProvider: null,
  webGpuAvailable: null,
  initDurationMs: null,
  inputWidth: YOLOX_TINY_MANIFEST.preprocessing.inputWidth,
  inputHeight: YOLOX_TINY_MANIFEST.preprocessing.inputHeight,
  sourceType: 'remote_manifest',
  errorMessage: null,
  providerNote: null,
};

function toBackendSourceType(sourceId: VideoSourceId): BackendSourceType {
  if (sourceId === 'upload') return 'upload';
  if (sourceId === 'webcam') return 'webcam';
  return 'synthetic_sample';
}

function getSourceDisplayName(
  sourceId: VideoSourceId,
  uploadedFileName: string | null,
): string {
  switch (sourceId) {
    case 'upload':
      return uploadedFileName ?? 'Uploaded Video (none)';
    case 'night_highway':
      return 'Night Highway (Sample)';
    case 'day_highway':
      return 'Day Highway (Sample)';
    case 'rush_hour':
      return 'Rush Hour (Sample)';
    case 'webcam':
      return 'Webcam';
  }
}

function toTrackerDetections(detections: readonly VehicleDetection[]) {
  return detections.map((d) => ({
    x: d.x,
    y: d.y,
    w: d.width,
    h: d.height,
    area: d.area,
    classId: d.classId,
    className: d.className,
    confidence: d.confidence,
    source: d.source,
  }));
}

export function App() {
  // Core UI state — Uploaded Video is default; camera is never requested automatically
  const [appState, setAppState] = useState<AppState>(AppState.Ready);
  const [detectionMethod, setDetectionMethod] =
    useState<DetectionMethod>('classical');
  const [yoloxConfig, setYoloxConfig] = useState<YoloxRuntimeConfig>({
    ...DEFAULT_YOLOX_CONFIG,
  });
  const [modelState, setModelState] =
    useState<ModelStateSnapshot>(INITIAL_MODEL_STATE);
  const [minTrackHits, setMinTrackHits] = useState<number>(3);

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
  const [classCounts, setClassCounts] = useState<Record<VehicleClassName, number>>(
    createEmptyClassCounts,
  );
  const [avgRoadOccupancyPct, setAvgRoadOccupancyPct] = useState<number | null>(0);
  const [occupancyLevel, setOccupancyLevel] = useState<OccupancyLevel>('Free');
  const [avgMotionIndex, setAvgMotionIndex] = useState<number | null>(0);
  const [motionHistory, setMotionHistory] = useState<number[]>([]);
  const [activeTracks, setActiveTracks] = useState<number>(0);
  const [frameIndex, setFrameIndex] = useState<number>(0);
  const [events, setEvents] = useState<CountedVehicleEvent[]>([]);
  const [perfSnapshot, setPerfSnapshot] = useState<PerfSnapshot>(INITIAL_PERF);

  const [comparisonRuns, setComparisonRuns] = useState<ComparisonRunRecord[]>([]);
  const [justRecordedNotice, setJustRecordedNotice] = useState<boolean>(false);

  const syncManagerRef = useRef<SessionSyncManager>(new SessionSyncManager());
  const [syncState, setSyncState] = useState<SyncStateSnapshot>(() =>
    syncManagerRef.current.getSnapshot(),
  );

  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('parameters');
  const [activeNav, setActiveNav] = useState<TopBarSection>('live');

  const [overlays, setOverlays] = useState<OverlayOptions>({
    showBoxes: true,
    showClassLabels: true,
    showConfidence: true,
    showTrackIds: true,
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
  const classicalDetectorRef = useRef<ClassicalVehicleDetector>(
    new ClassicalVehicleDetector(),
  );
  const yoloxDetectorRef = useRef<YOLOXVehicleDetector>(
    new YOLOXVehicleDetector({ config: DEFAULT_YOLOX_CONFIG }),
  );
  const trackerRef = useRef<MultiObjectTracker>(new MultiObjectTracker());
  const counterRef = useRef<VehicleCounter>(new VehicleCounter());
  const motionRef = useRef<MotionAndOccupancyAnalyzer>(
    new MotionAndOccupancyAnalyzer(10),
  );
  const perfMonitorRef = useRef<PipelinePerfMonitor>(
    new PipelinePerfMonitor(TARGET_FPS, 60),
  );

  // Pre-allocated timing scratch object reused each frame
  const stageTimingsRef = useRef<FrameStageTimings>({
    captureMs: 0,
    detectionMs: 0,
    trackingMs: 0,
    analyticsMs: 0,
    renderingMs: 0,
  });

  // Mutable live pipeline state accessed inside requestAnimationFrame & async callbacks
  const appStateRef = useRef<AppState>(appState);
  const detectionMethodRef = useRef<DetectionMethod>(detectionMethod);
  const yoloxConfigRef = useRef<YoloxRuntimeConfig>(yoloxConfig);
  const sourceIdRef = useRef<VideoSourceId>(sourceId);
  const settingsRef = useRef<SceneSettings>(settings);
  const modeOverrideRef = useRef<SceneModeOverride>(modeOverride);
  const overlaysRef = useRef<OverlayOptions>(overlays);
  const frameCountRef = useRef<number>(0);
  const totalDetectionsRef = useRef<number>(0);
  const lineFlashRef = useRef<number>(0);
  const lastBoxesRef = useRef<TrackedBox[]>([]);
  const lastMaskRef = useRef<{
    mask: Uint8Array | null;
    width: number;
    height: number;
  }>({ mask: null, width: 0, height: 0 });
  const lastOccupancyRef = useRef<number | null>(0);
  const lastMotionIndexRef = useRef<number | null>(0);
  const hasAutoConfiguredRef = useRef<boolean>(false);
  const webcamRequestIdRef = useRef<number>(0);

  // Async YOLOX inference coordination (non-overlapping, latest-frame-wins, stale cancellation)
  const inferenceInFlightRef = useRef<boolean>(false);
  const runGenerationRef = useRef<number>(0);
  const yoloxTickCounterRef = useRef<number>(0);
  const uploadedFileNameRef = useRef<string | null>(uploadedFileName);
  const modelStateRef = useRef<ModelStateSnapshot>(modelState);
  const videoInputStateRef = useRef<VideoInputState>(videoInputState);
  // Tracks the actual execution provider used by the currently active analysis session
  const activeSessionProviderRef = useRef<string>('canvas-cpu');

  useEffect(() => {
    uploadedFileNameRef.current = uploadedFileName;
  }, [uploadedFileName]);

  useEffect(() => {
    modelStateRef.current = modelState;
  }, [modelState]);

  useEffect(() => {
    videoInputStateRef.current = videoInputState;
  }, [videoInputState]);

  // Keep refs synced with latest React state
  useEffect(() => {
    appStateRef.current = appState;
  }, [appState]);

  useEffect(() => {
    detectionMethodRef.current = detectionMethod;
  }, [detectionMethod]);

  useEffect(() => {
    yoloxConfigRef.current = yoloxConfig;
  }, [yoloxConfig]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    modeOverrideRef.current = modeOverride;
  }, [modeOverride]);

  useEffect(() => {
    overlaysRef.current = overlays;
  }, [overlays]);

  // Subscribe to real YOLOX model lifecycle updates & dispose session on unmount
  useEffect(() => {
    const detector = yoloxDetectorRef.current;
    const unsubscribe = detector.subscribeModelState((snap) => {
      setModelState(snap);
    });
    return () => {
      unsubscribe();
      void detector.dispose();
    };
  }, []);

  // Subscribe to backend SessionSyncManager, probe health, and handle online/offline transitions
  useEffect(() => {
    const manager = syncManagerRef.current;
    const unsubSync = manager.subscribe((snap) => {
      setSyncState(snap);
    });
    const unsubComp = manager.subscribeComparisonStatus(
      (clientRunId, status, backendRunId) => {
        setComparisonRuns((prev) =>
          prev.map((run) =>
            run.id === clientRunId
              ? {
                  ...run,
                  syncStatus: status,
                  backendRunId: backendRunId ?? run.backendRunId,
                }
              : run,
          ),
        );
      },
    );

    void manager.checkConnection();

    const handleOnline = () => {
      void manager.retrySync();
    };
    const handleOffline = () => {
      void manager.checkConnection();
    };
    const handlePageHide = () => {
      const method = detectionMethodRef.current;
      const isYolox = method === 'yolox';
      const provider = isYolox
        ? (modelStateRef.current.activeProvider ??
          activeSessionProviderRef.current ??
          'unloaded')
        : 'canvas-cpu';
      void manager.flushBestEffortOnUnload(
        buildSessionStatsSnapshot({
          detectorMethod: method,
          executionProvider: provider,
          totalProcessedFrames: frameCountRef.current,
          totalDetections: totalDetectionsRef.current,
          totalCounted: counterRef.current.vehicleCount,
          positiveDirectionCount: counterRef.current.positiveDirectionCount,
          negativeDirectionCount: counterRef.current.negativeDirectionCount,
          classCounts: counterRef.current.classCounts,
          perf: perfMonitorRef.current.getSnapshot(),
          lastRoadOccupancyPct: lastOccupancyRef.current,
        }),
      );
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pagehide', handlePageHide);
      unsubSync();
      unsubComp();
      manager.dispose();
    };
  }, []);

  const buildStartSessionInput = useCallback((): StartSessionInput => {
    const isYolox = detectionMethodRef.current === 'yolox';
    const curSource = sourceIdRef.current;
    const curModel = modelStateRef.current;
    const curSettings = settingsRef.current;
    const meta = videoInputStateRef.current.metadata;
    const width =
      curSource === 'upload' && meta?.validDimensions ? meta.width : PROCESS_WIDTH;
    const height =
      curSource === 'upload' && meta?.validDimensions ? meta.height : PROCESS_HEIGHT;

    return {
      sourceType: toBackendSourceType(curSource),
      sourceLabel: getSourceDisplayName(curSource, uploadedFileNameRef.current),
      detectorMethod: detectionMethodRef.current,
      modelName: isYolox ? curModel.modelName : 'Adaptive Single-Gaussian',
      modelVersion: isYolox
        ? `${curModel.inputWidth}x${curModel.inputHeight}`
        : 'phase-1-cv',
      executionProvider: isYolox
        ? (curModel.activeProvider ?? 'unloaded')
        : 'canvas-cpu',
      videoWidth: width,
      videoHeight: height,
      settingsJson: {
        sceneMode: curSettings.mode,
        roiStart: curSettings.roiStart,
        roiEnd: curSettings.roiEnd,
        lineOrientation: curSettings.lineOrientation,
        lineRatio: curSettings.lineRatio,
        confidenceThreshold: isYolox
          ? yoloxConfigRef.current.confidenceThreshold
          : null,
        nmsIouThreshold: isYolox ? yoloxConfigRef.current.nmsIouThreshold : null,
      },
    };
  }, []);

  const buildCurrentSessionStats = useCallback(
    (
      methodOverride?: DetectionMethod,
      providerOverride?: string | null,
    ): SessionStatsSnapshot => {
      const snap = perfMonitorRef.current.getSnapshot();
      const method = methodOverride ?? detectionMethodRef.current;
      const isYolox = method === 'yolox';
      const provider =
        providerOverride !== undefined
          ? providerOverride
          : isYolox
            ? (modelStateRef.current.activeProvider ??
              activeSessionProviderRef.current ??
              'unloaded')
            : 'canvas-cpu';

      return buildSessionStatsSnapshot({
        detectorMethod: method,
        executionProvider: provider,
        totalProcessedFrames: frameCountRef.current,
        totalDetections: totalDetectionsRef.current,
        totalCounted: counterRef.current.vehicleCount,
        positiveDirectionCount: counterRef.current.positiveDirectionCount,
        negativeDirectionCount: counterRef.current.negativeDirectionCount,
        classCounts: counterRef.current.classCounts,
        perf: snap,
        lastRoadOccupancyPct: lastOccupancyRef.current,
      });
    },
    [],
  );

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
   * Renders the current source frame at full 1280x720 resolution into sourceCanvas.
   * Returns true if a valid frame was drawn.
   */
  const renderSourceToFullCanvas = useCallback(
    (advanceSimulation: boolean): boolean => {
      ensureOffscreenCanvases();
      const srcCanvas = sourceCanvasRef.current;
      if (!srcCanvas) return false;
      const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
      if (!srcCtx) return false;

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
        return true;
      }

      const video = videoElementRef.current;
      if (
        !video ||
        video.readyState < 2 ||
        video.videoWidth <= 0 ||
        video.videoHeight <= 0
      ) {
        srcCtx.fillStyle = '#0B0F17';
        srcCtx.fillRect(0, 0, PROCESS_WIDTH, PROCESS_HEIGHT);
        return false;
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
      return true;
    },
    [ensureOffscreenCanvases],
  );

  /**
   * Renders full-resolution frame and downscales to 320x180 RGBA buffer for
   * Classical CV background subtraction & scene luma analysis.
   */
  const captureClassicalRgba = useCallback(
    (advanceSimulation: boolean): Uint8ClampedArray | null => {
      const ok = renderSourceToFullCanvas(advanceSimulation);
      if (!ok) return null;
      const srcCanvas = sourceCanvasRef.current;
      const anaCanvas = analysisCanvasRef.current;
      if (!srcCanvas || !anaCanvas) return null;
      const anaCtx = anaCanvas.getContext('2d', { willReadFrequently: true });
      if (!anaCtx) return null;

      anaCtx.drawImage(srcCanvas, 0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
      return anaCtx.getImageData(0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT).data;
    },
    [renderSourceToFullCanvas],
  );

  /**
   * Draws sourceCanvas + unified CV/YOLOX overlays onto visible 1280x720 canvas.
   */
  const paintDisplayCanvas = useCallback(() => {
    const display = displayCanvasRef.current;
    const srcCanvas = sourceCanvasRef.current;
    if (!display || !srcCanvas) return;

    const ctx = display.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(srcCanvas, 0, 0, PROCESS_WIDTH, PROCESS_HEIGHT);
    const isYolox = detectionMethodRef.current === 'yolox';
    drawVisionOverlays({
      ctx,
      settings: settingsRef.current,
      mode: settingsRef.current.mode,
      detectionMethod: detectionMethodRef.current,
      vehicleCount: counterRef.current.vehicleCount,
      avgRoadOccupancyPct: isYolox ? null : lastOccupancyRef.current,
      avgMotionIndex: isYolox ? null : lastMotionIndexRef.current,
      appState: appStateRef.current,
      boxes: lastBoxesRef.current,
      trails: trackerRef.current.trails,
      lineFlashFrames: lineFlashRef.current,
      roiMask: isYolox ? null : lastMaskRef.current.mask,
      maskWidth: lastMaskRef.current.width,
      maskHeight: lastMaskRef.current.height,
      options: overlaysRef.current,
    });
  }, []);

  /**
   * Builds the current CountingLineConfig from active settings.
   */
  const buildCountingLineConfig = useCallback(
    (activeSettings: SceneSettings): CountingLineConfig => ({
      orientation: activeSettings.lineOrientation,
      position:
        activeSettings.lineOrientation === 'horizontal'
          ? Math.round(PROCESS_HEIGHT * activeSettings.lineRatio)
          : Math.round(PROCESS_WIDTH * activeSettings.lineRatio),
    }),
    [],
  );

  /**
   * METHOD A — Classical CV synchronous frame pipeline.
   */
  const processClassicalFrame = useCallback(
    (advanceSource: boolean, forceSyncUi = false) => {
      const t0 = performance.now();
      const rgba = captureClassicalRgba(advanceSource);
      const tCaptureEnd = performance.now();

      if (!rgba) {
        paintDisplayCanvas();
        return;
      }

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

        // 1. Adaptive single-Gaussian background subtraction (full-frame boxes)
        const tDetStart = performance.now();
        const detOut = classicalDetectorRef.current.detect({
          rgba,
          analysisWidth: ANALYSIS_WIDTH,
          analysisHeight: ANALYSIS_HEIGHT,
          settings: activeSettings,
          outputWidth: PROCESS_WIDTH,
          outputHeight: PROCESS_HEIGHT,
        });
        const tDetEnd = performance.now();

        totalDetectionsRef.current += detOut.detections.length;

        lastMaskRef.current = {
          mask: detOut.rawOutput.roiMask,
          width: detOut.rawOutput.roiWidth,
          height: detOut.rawOutput.roiHeight,
        };

        // 2. Shared Hungarian multi-object tracker (full-frame coordinates)
        const trackedRaw = trackerRef.current.update(
          toTrackerDetections(detOut.detections),
          activeSettings.maxTrackDistance,
        );
        const tTrackEnd = performance.now();

        // 3. Shared directional vehicle counter (roiY1 = 0 because detections are full-frame)
        const lineConfig = buildCountingLineConfig(activeSettings);
        const evalResult = counterRef.current.evaluate(
          trackedRaw,
          0,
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
          detOut.rawOutput.roiGray,
          detOut.rawOutput.roiWidth,
          detOut.rawOutput.roiHeight,
          detOut.rawOutput.roiMask,
          detOut.rawOutput.foregroundPixelCount,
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
        stages.preprocessMs = undefined;
        stages.inferenceMs = undefined;
        stages.postprocessMs = undefined;

        perfMonitorRef.current.recordFrame(tRenderEnd - t0, tRenderEnd, stages);

        if (
          forceSyncUi ||
          evalResult.newlyCounted.length > 0 ||
          frameCountRef.current % 3 === 0
        ) {
          setVehicleCount(evalResult.vehicleCount);
          setPositiveDirCount(evalResult.positiveDirectionCount);
          setNegativeDirCount(evalResult.negativeDirectionCount);
          setClassCounts(evalResult.classCounts);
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
            syncManagerRef.current.enqueueCountedEvents(evalResult.newlyCounted);
          }
          activeSessionProviderRef.current = 'canvas-cpu';
          if (
            frameCountRef.current === 1 ||
            evalResult.newlyCounted.length > 0 ||
            frameCountRef.current % 15 === 0
          ) {
            syncManagerRef.current.updateActiveSessionStats(
              buildCurrentSessionStats('classical', 'canvas-cpu'),
              frameCountRef.current % 60 === 0,
            );
          }
        }
        return;
      }

      paintDisplayCanvas();
    },
    [
      buildCountingLineConfig,
      buildCurrentSessionStats,
      captureClassicalRgba,
      paintDisplayCanvas,
    ],
  );

  /**
   * METHOD B — Asynchronous non-overlapping YOLOX ONNX Runtime frame pipeline.
   * Captures full-resolution 1280x720 source canvas, runs real ONNX inference,
   * discards stale results on source/detector switch, and feeds detections into
   * the shared Hungarian tracker and directional/class-wise counter.
   */
  const runYoloxFrameAsync = useCallback(
    async (advanceSource: boolean, forceSyncUi = false): Promise<void> => {
      if (inferenceInFlightRef.current) {
        if (advanceSource) {
          perfMonitorRef.current.recordSkippedFrames(1);
        }
        return;
      }

      const t0 = performance.now();
      const ok = renderSourceToFullCanvas(advanceSource);
      const tCaptureEnd = performance.now();

      if (!ok) {
        paintDisplayCanvas();
        return;
      }

      if (!advanceSource) {
        paintDisplayCanvas();
        return;
      }

      const detector = yoloxDetectorRef.current;
      if (!detector.isReady()) {
        // Never silently fall back to Classical CV while YOLOX mode is active
        paintDisplayCanvas();
        return;
      }

      const srcCanvas = sourceCanvasRef.current;
      if (!srcCanvas) return;

      const gen = runGenerationRef.current;
      const activeSettings = settingsRef.current;
      const roiBounds = {
        y1: Math.round(PROCESS_HEIGHT * activeSettings.roiStart),
        y2: Math.round(PROCESS_HEIGHT * activeSettings.roiEnd),
      };

      inferenceInFlightRef.current = true;

      try {
        const detRes = await detector.detect({
          sourceCanvas: srcCanvas,
          roiBounds,
        });

        // Cancel stale result if detector/source/reset changed mid-inference
        if (
          gen !== runGenerationRef.current ||
          detectionMethodRef.current !== 'yolox'
        ) {
          return;
        }

        frameCountRef.current += 1;
        totalDetectionsRef.current += detRes.detections.length;

        const tTrackStart = performance.now();
        const trackedRaw = trackerRef.current.update(
          toTrackerDetections(detRes.detections),
          activeSettings.maxTrackDistance,
        );
        const tTrackEnd = performance.now();

        const lineConfig = buildCountingLineConfig(activeSettings);
        const evalResult = counterRef.current.evaluate(
          trackedRaw,
          0,
          lineConfig,
          frameCountRef.current,
          activeSettings.mode,
          trackerRef.current.getActiveTrackIds(),
        );
        const tAnalyticsEnd = performance.now();

        lastBoxesRef.current = evalResult.boxes;
        lastOccupancyRef.current = null;
        lastMotionIndexRef.current = null;

        if (evalResult.lineCrossed) {
          lineFlashRef.current = 8;
        } else if (lineFlashRef.current > 0) {
          lineFlashRef.current -= 1;
        }

        paintDisplayCanvas();
        const tRenderEnd = performance.now();

        const stages = stageTimingsRef.current;
        stages.captureMs = tCaptureEnd - t0;
        stages.detectionMs =
          detRes.preprocessMs + detRes.inferenceMs + detRes.postprocessMs;
        stages.trackingMs = tTrackEnd - tTrackStart;
        stages.analyticsMs = tAnalyticsEnd - tTrackEnd;
        stages.renderingMs = tRenderEnd - tAnalyticsEnd;
        stages.preprocessMs = detRes.preprocessMs;
        stages.inferenceMs = detRes.inferenceMs;
        stages.postprocessMs = detRes.postprocessMs;

        perfMonitorRef.current.recordFrame(tRenderEnd - t0, tRenderEnd, stages);

        if (
          forceSyncUi ||
          evalResult.newlyCounted.length > 0 ||
          frameCountRef.current % 2 === 0 ||
          frameCountRef.current <= 3
        ) {
          setVehicleCount(evalResult.vehicleCount);
          setPositiveDirCount(evalResult.positiveDirectionCount);
          setNegativeDirCount(evalResult.negativeDirectionCount);
          setClassCounts(evalResult.classCounts);
          setAvgRoadOccupancyPct(null);
          setAvgMotionIndex(null);
          setActiveTracks(evalResult.boxes.length);
          setFrameIndex(frameCountRef.current);
          setPerfSnapshot(perfMonitorRef.current.getSnapshot(tRenderEnd));
          if (evalResult.newlyCounted.length > 0) {
            setEvents((prev) =>
              [...evalResult.newlyCounted, ...prev].slice(0, 120),
            );
            syncManagerRef.current.enqueueCountedEvents(evalResult.newlyCounted);
          }
          const currentProvider =
            modelStateRef.current.activeProvider ??
            activeSessionProviderRef.current ??
            'unloaded';
          activeSessionProviderRef.current = currentProvider;
          if (
            frameCountRef.current === 1 ||
            evalResult.newlyCounted.length > 0 ||
            frameCountRef.current % 15 === 0
          ) {
            syncManagerRef.current.updateActiveSessionStats(
              buildCurrentSessionStats('yolox', currentProvider),
              frameCountRef.current % 30 === 0,
            );
          }
        }
      } catch (err) {
        if (gen !== runGenerationRef.current) return;
        const msg =
          err instanceof Error
            ? err.message
            : 'YOLOX inference failed unexpectedly.';
        setStreamError(`YOLOX inference error: ${msg}`);
        setAppState(AppState.Paused);
        appStateRef.current = AppState.Paused;
      } finally {
        inferenceInFlightRef.current = false;
      }
    },
    [
      buildCountingLineConfig,
      buildCurrentSessionStats,
      paintDisplayCanvas,
      renderSourceToFullCanvas,
    ],
  );

  /**
   * Initializes the YOLOX ONNX model cleanly with error handling.
   */
  const initializeYoloxModel = useCallback(async () => {
    setStreamError(null);
    try {
      await yoloxDetectorRef.current.initialize();
    } catch {
      // ModelManager already emits detailed error state to InspectorSidebar
    }
  }, []);

  /**
   * Resets CV state, counts, and tracking history while preserving selected source
   * and loaded ONNX model session.
   */
  const resetPipelineState = useCallback(
    (
      nextState: AppState = AppState.Ready,
      reconfigureScene = true,
      options?: { skipSessionComplete?: boolean },
    ) => {
      if (
        !options?.skipSessionComplete &&
        syncManagerRef.current.getActiveLocalSessionId()
      ) {
        void syncManagerRef.current.completeActiveSession(
          buildCurrentSessionStats(),
        );
      }

      runGenerationRef.current += 1;
      yoloxTickCounterRef.current = 0;

      classicalDetectorRef.current.reset();
      yoloxDetectorRef.current.reset();
      trackerRef.current.reset();
      counterRef.current.reset();
      motionRef.current.reset();
      perfMonitorRef.current.reset();

      frameCountRef.current = 0;
      totalDetectionsRef.current = 0;
      lineFlashRef.current = 0;
      lastBoxesRef.current = [];
      lastMaskRef.current = { mask: null, width: 0, height: 0 };

      const isYolox = detectionMethodRef.current === 'yolox';
      lastOccupancyRef.current = isYolox ? null : 0;
      lastMotionIndexRef.current = isYolox ? null : 0;
      if (reconfigureScene) {
        hasAutoConfiguredRef.current = false;
      }

      setVehicleCount(0);
      setPositiveDirCount(0);
      setNegativeDirCount(0);
      setClassCounts(createEmptyClassCounts());
      setAvgRoadOccupancyPct(isYolox ? null : 0);
      setOccupancyLevel('Free');
      setAvgMotionIndex(isYolox ? null : 0);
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
        const rgba = captureClassicalRgba(false);
        if (rgba) {
          if (reconfigureScene) {
            hasAutoConfiguredRef.current = true;
            const analysis = analyzeScene(rgba, modeOverrideRef.current);
            setBrightness(analysis.brightness);
            setDetectedMode(analysis.detectedMode);
            settingsRef.current = analysis.settings;
            setSettings(analysis.settings);
          }
          if (!isYolox) {
            classicalDetectorRef.current.detect({
              rgba,
              analysisWidth: ANALYSIS_WIDTH,
              analysisHeight: ANALYSIS_HEIGHT,
              settings: settingsRef.current,
              outputWidth: PROCESS_WIDTH,
              outputHeight: PROCESS_HEIGHT,
            });
          }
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
    [
      buildCurrentSessionStats,
      captureClassicalRgba,
      clearDisplayCanvas,
      paintDisplayCanvas,
    ],
  );

  // Initial mount: stay in Uploaded Video default mode without touching camera permissions
  useEffect(() => {
    clearDisplayCanvas();
    return () => {
      runGenerationRef.current += 1;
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
  }, [
    overlays,
    settings,
    appState,
    sourceId,
    uploadedFileName,
    webcamStatus,
    detectionMethod,
    paintDisplayCanvas,
  ]);

  // Main requestAnimationFrame processing loop (~30fps display pacing)
  useEffect(() => {
    let rafId = 0;
    let lastTick = 0;

    const loop = (timestamp: number) => {
      if (appStateRef.current === AppState.Running) {
        if (timestamp - lastTick >= FRAME_INTERVAL_MS - 1) {
          lastTick = timestamp;
          if (detectionMethodRef.current === 'classical') {
            processClassicalFrame(true, false);
          } else {
            // Keep video smoothly visible on canvas even while async inference runs
            yoloxTickCounterRef.current += 1;
            const interval = yoloxConfigRef.current.frameInterval;
            const shouldInfer = yoloxTickCounterRef.current % interval === 0;

            if (shouldInfer && !inferenceInFlightRef.current) {
              void runYoloxFrameAsync(true, false);
            } else {
              if (shouldInfer && inferenceInFlightRef.current) {
                perfMonitorRef.current.recordSkippedFrames(1);
              }
              renderSourceToFullCanvas(true);
              paintDisplayCanvas();
            }
          }
        }
      }
      rafId = window.requestAnimationFrame(loop);
    };

    rafId = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    paintDisplayCanvas,
    processClassicalFrame,
    renderSourceToFullCanvas,
    runYoloxFrameAsync,
  ]);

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

  const handleSelectDetectionMethod = (nextMethod: DetectionMethod) => {
    const previousMethod = detectionMethodRef.current;
    if (nextMethod === previousMethod) return;
    setStreamError(null);
    runGenerationRef.current += 1;

    // Capture outgoing session metadata BEFORE mutating detector refs or cancelling YOLOX state
    const previousProvider =
      previousMethod === 'yolox'
        ? (modelStateRef.current.activeProvider ??
          activeSessionProviderRef.current ??
          'unloaded')
        : 'canvas-cpu';
    const perfSnap = perfMonitorRef.current.getSnapshot();

    void finalizeSessionBeforeDetectorSwitch({
      syncManager: syncManagerRef.current,
      outgoingStats: {
        detectorMethod: previousMethod,
        executionProvider: previousProvider,
        totalProcessedFrames: frameCountRef.current,
        totalDetections: totalDetectionsRef.current,
        totalCounted: counterRef.current.vehicleCount,
        positiveDirectionCount: counterRef.current.positiveDirectionCount,
        negativeDirectionCount: counterRef.current.negativeDirectionCount,
        classCounts: counterRef.current.classCounts,
        perf: perfSnap,
        lastRoadOccupancyPct: lastOccupancyRef.current,
      },
      applyNextDetector: () => {
        if (nextMethod === 'classical') {
          yoloxDetectorRef.current.cancelLoading();
        }
        detectionMethodRef.current = nextMethod;
        activeSessionProviderRef.current =
          nextMethod === 'yolox'
            ? (modelStateRef.current.activeProvider ?? 'unloaded')
            : 'canvas-cpu';
        setDetectionMethod(nextMethod);
        resetPipelineState(AppState.Ready, false, { skipSessionComplete: true });
      },
    });

    if (nextMethod === 'yolox' && !yoloxDetectorRef.current.isReady()) {
      void initializeYoloxModel();
    }
  };

  const handleUpdateYoloxConfig = (patch: Partial<YoloxRuntimeConfig>) => {
    const prevPref = yoloxConfigRef.current.providerPreference;
    const next = validateYoloxConfig({ ...yoloxConfigRef.current, ...patch });
    yoloxConfigRef.current = next;
    setYoloxConfig(next);
    yoloxDetectorRef.current.updateConfig(next);

    // Only reinitialize session if user explicitly changed Execution Provider preference
    // while a model is already loaded (reuses cached model bytes without re-downloading).
    if (
      patch.providerPreference &&
      patch.providerPreference !== prevPref &&
      (modelState.status === 'ready' ||
        modelState.status === 'running' ||
        modelState.status === 'error')
    ) {
      setAppState(AppState.Paused);
      appStateRef.current = AppState.Paused;
      void initializeYoloxModel();
    }
  };

  const handleUpdateMinTrackHits = (hits: number) => {
    const clamped = Math.max(1, Math.min(5, Math.round(hits)));
    setMinTrackHits(clamped);
    trackerRef.current.setMinHitsToConfirm(clamped);
  };

  const handleLoadLocalOnnxFile = async (file: File) => {
    setStreamError(null);
    setAppState(AppState.Paused);
    appStateRef.current = AppState.Paused;
    try {
      await yoloxDetectorRef.current.loadLocalModelFile(file);
    } catch {
      // Error state surfaced directly in YOLOX Model Status card
    }
  };

  const handleToggleRun = () => {
    setStreamError(null);
    if (detectionMethodRef.current === 'yolox' && !yoloxDetectorRef.current.isReady()) {
      return;
    }

    if (appState === AppState.Running) {
      setAppState(AppState.Paused);
      setVideoInputState((prev) => transitionVideoState(prev, { type: 'PAUSE' }));
      syncManagerRef.current.updateActiveSessionStats(
        buildCurrentSessionStats(),
        true,
      );
    } else {
      if (
        sourceId === 'upload' &&
        videoInputState.phase === 'ended' &&
        videoElementRef.current
      ) {
        videoElementRef.current.currentTime = 0;
        setVideoInputState((prev) =>
          transitionVideoState(prev, { type: 'RESTART' }),
        );
        resetPipelineState(AppState.Running, false);
        perfMonitorRef.current.markResumed();
        syncManagerRef.current.ensureActiveSession(buildStartSessionInput());
        return;
      }

      perfMonitorRef.current.markResumed();
      syncManagerRef.current.ensureActiveSession(buildStartSessionInput());
      setAppState(AppState.Running);
      setVideoInputState((prev) => transitionVideoState(prev, { type: 'PLAY' }));
    }
  };

  const handleStepFrame = () => {
    if (appState === AppState.Running) return;
    if (detectionMethodRef.current === 'yolox' && !yoloxDetectorRef.current.isReady()) {
      return;
    }

    if (sourceId === 'upload' && videoElementRef.current) {
      const video = videoElementRef.current;
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      if (duration > 0 && video.currentTime >= duration - 0.02) {
        video.currentTime = 0;
        classicalDetectorRef.current.reset();
        motionRef.current.reset();
        setVideoInputState((prev) =>
          transitionVideoState(prev, {
            type: 'SEEK_COMPLETE',
            timeSec: 0,
            wasPlaying: false,
          }),
        );
      } else {
        video.currentTime = Math.min(
          duration || video.currentTime + 1 / 30,
          video.currentTime + 1 / 30,
        );
      }
    }
    setAppState(AppState.Paused);
    appStateRef.current = AppState.Paused;
    perfMonitorRef.current.markResumed();
    syncManagerRef.current.ensureActiveSession(buildStartSessionInput());

    if (detectionMethodRef.current === 'classical') {
      processClassicalFrame(true, true);
    } else {
      void runYoloxFrameAsync(true, true);
    }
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

      const canAutoRun =
        detectionMethodRef.current === 'classical' ||
        yoloxDetectorRef.current.isReady();
      const nextState = canAutoRun ? AppState.Running : AppState.Ready;
      if (canAutoRun) {
        syncManagerRef.current.ensureActiveSession(buildStartSessionInput());
      }
      setAppState(nextState);
      appStateRef.current = nextState;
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
    setActiveNav('live');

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
    classicalDetectorRef.current.reset();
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
      setClassCounts(createEmptyClassCounts());
      setEvents([]);
    }
  };

  const handleResetDefaults = () => {
    const preset = getPresetSettings(settings.mode);
    settingsRef.current = preset;
    setSettings(preset);
    classicalDetectorRef.current.reset();
    motionRef.current.reset();
  };

  const handleToggleOverlay = (key: keyof OverlayOptions) => {
    setOverlays((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleExportCsv = () => {
    if (events.length === 0) return;
    const header =
      'id,mode,detector_source,class_name,class_id,confidence,orientation,direction,frame,centroid_x,centroid_y,life_frames,hits,width_px,height_px,time\n';
    const rows = events
      .map(
        (e) =>
          `${e.id},${e.mode},${e.source},${e.className},${e.classId ?? ''},${e.confidence !== undefined ? e.confidence.toFixed(3) : ''},${e.orientation},${e.direction},${e.frame},${e.centroidX},${e.centroidY},${e.life},${e.hits},${e.width},${e.height},${e.timestamp}`,
      )
      .join('\n');
    const blob = new Blob([header + rows], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `visionflow-detections-${detectionMethod}-${settings.mode.toLowerCase()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  /**
   * Captures the currently measured session run into Comparison Lab.
   */
  const handleRecordComparisonRun = () => {
    const snap = perfMonitorRef.current.getSnapshot();
    if (frameCountRef.current <= 0) return;

    const isYolox = detectionMethodRef.current === 'yolox';
    const curSettings = settingsRef.current;
    const meta = videoInputState.metadata;
    const resolution =
      sourceId === 'upload' && meta && meta.validDimensions
        ? `${meta.width}×${meta.height}`
        : `${PROCESS_WIDTH}×${PROCESS_HEIGHT}`;

    const record: ComparisonRunRecord = {
      id: `${detectionMethodRef.current}-${Date.now()}`,
      recordedAtIso: new Date().toISOString(),
      method: detectionMethodRef.current,
      modelName: isYolox
        ? `${modelState.modelName} (${modelState.inputWidth}×${modelState.inputHeight})`
        : 'Adaptive Single-Gaussian',
      executionProvider: isYolox
        ? modelState.activeProvider ?? 'unloaded'
        : 'canvas-cpu',
      sourceLabel: getSourceDisplayName(sourceId, uploadedFileName),
      videoResolution: resolution,
      roiRange: `${Math.round(curSettings.roiStart * 100)}%-${Math.round(curSettings.roiEnd * 100)}%`,
      lineConfig: `${curSettings.lineOrientation} @ ${Math.round(curSettings.lineRatio * 100)}%`,
      framesProcessed: frameCountRef.current,
      processingFps: snap.processingFps,
      avgFramePipelineMs: snap.avgFramePipelineMs,
      p95FramePipelineMs: snap.p95FramePipelineMs,
      avgInferenceMs: isYolox ? snap.yoloxStages?.inferenceMs ?? null : null,
      modelInitMs: isYolox ? modelState.initDurationMs : 0,
      estimatedDroppedFrames: snap.estimatedDroppedFrames,
      totalDetections: totalDetectionsRef.current,
      totalCounted: counterRef.current.vehicleCount,
      positiveDirectionCount: counterRef.current.positiveDirectionCount,
      negativeDirectionCount: counterRef.current.negativeDirectionCount,
      classCounts: { ...counterRef.current.classCounts },
      avgRoadOccupancyPct: isYolox ? null : lastOccupancyRef.current,
      syncStatus: syncState.backendConfigured ? 'pending' : 'local',
    };

    setComparisonRuns((prev) => [record, ...prev].slice(0, 20));
    syncManagerRef.current.persistComparisonRun(record, buildStartSessionInput());
    setJustRecordedNotice(true);
    window.setTimeout(() => setJustRecordedNotice(false), 1800);
  };

  const handleExportComparisonCsv = () => {
    if (comparisonRuns.length === 0) return;
    const csv = buildComparisonCsv(comparisonRuns);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'visionflow-comparison-lab.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleStartMethodTestFromLab = (method: DetectionMethod) => {
    setActiveNav('live');
    if (method !== detectionMethodRef.current) {
      handleSelectDetectionMethod(method);
    } else {
      handleReset();
    }
  };

  const handleSelectSection = (section: TopBarSection) => {
    setActiveNav(section);
    if (section === 'parameters' || section === 'detections') {
      setInspectorTab(section);
      const el = document.getElementById('inspector');
      if (el && window.innerWidth < 1024) {
        el.scrollIntoView({ behavior: 'smooth' });
      }
    } else if (section === 'live') {
      const el = document.getElementById('viewport');
      el?.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const yoloxReady =
    modelState.status === 'ready' || modelState.status === 'running';

  const stateName =
    appState === AppState.Running
      ? 'running'
      : appState === AppState.Paused
        ? 'paused'
        : 'ready';

  const isComparisonView = activeNav === 'comparison';
  const isSessionsView = activeNav === 'sessions';
  const pendingTotal =
    syncState.pendingEventCount +
    syncState.pendingComparisonCount +
    syncState.pendingCompletionCount +
    syncState.pendingDeleteCount;

  return (
    <div
      data-state={stateName}
      data-detector={detectionMethod}
      data-backend-status={syncState.connectionStatus}
      className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col"
    >
      <TopBar
        activeSection={activeNav}
        comparisonRunCount={comparisonRuns.length}
        sessionCount={syncState.sessions.length}
        connectionStatus={syncState.connectionStatus}
        pendingCount={pendingTotal}
        onRetrySync={() => void syncManagerRef.current.retrySync()}
        onSelectSection={handleSelectSection}
        onUploadFile={handleUploadFile}
      />

      <main className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-3.5 px-4 py-3.5 sm:px-6">
        {/* Top Metrics Strip */}
        <MetricsBar
          detectionMethod={detectionMethod}
          vehicleCount={vehicleCount}
          positiveDirectionCount={positiveDirCount}
          negativeDirectionCount={negativeDirCount}
          classCounts={classCounts}
          lineOrientation={settings.lineOrientation}
          sceneMode={settings.mode}
          modeOverride={modeOverride}
          brightness={brightness}
          avgRoadOccupancyPct={avgRoadOccupancyPct}
          occupancyLevel={occupancyLevel}
          avgMotionIndex={avgMotionIndex}
          motionHistory={motionHistory}
          perf={perfSnapshot}
          activeProvider={modelState.activeProvider}
          activeTracks={activeTracks}
          frameIndex={frameIndex}
          appState={appState}
        />

        {/* Comparison Lab Panel */}
        {isComparisonView && (
          <ComparisonLabPanel
            runs={comparisonRuns}
            activeMethod={detectionMethod}
            currentSourceLabel={getSourceDisplayName(sourceId, uploadedFileName)}
            canRecordCurrent={frameIndex > 0}
            onRecordCurrentRun={handleRecordComparisonRun}
            onStartMethodTest={handleStartMethodTestFromLab}
            onExportComparisonCsv={handleExportComparisonCsv}
            onDeleteRun={(id) => {
              const target = comparisonRuns.find((r) => r.id === id);
              if (target?.backendRunId) {
                void syncManagerRef.current.deletePersistedComparisonRun(
                  target.backendRunId,
                );
              }
              setComparisonRuns((prev) => prev.filter((r) => r.id !== id));
            }}
            onClearRuns={() => setComparisonRuns([])}
          />
        )}

        {/* Saved Session History & Detail Panel */}
        {isSessionsView && (
          <SessionHistoryPanel
            connectionStatus={syncState.connectionStatus}
            backendConfigured={syncState.backendConfigured}
            pendingEventCount={syncState.pendingEventCount}
            pendingComparisonCount={syncState.pendingComparisonCount}
            pendingCompletionCount={syncState.pendingCompletionCount}
            pendingDeleteCount={syncState.pendingDeleteCount}
            lastSyncedAtIso={syncState.lastSyncedAtIso}
            lastError={syncState.lastError}
            sessions={syncState.sessions}
            activeLocalSessionId={syncState.activeLocalSessionId}
            onCheckConnection={() => void syncManagerRef.current.checkConnection()}
            onRetrySync={() => void syncManagerRef.current.retrySync()}
            onFetchSummary={(localId) =>
              syncManagerRef.current.fetchSessionSummary(localId)
            }
            onDeleteSession={(localId) =>
              syncManagerRef.current.deleteSession(localId)
            }
          />
        )}

        {/* Primary 2-Column Engineering Workspace (kept mounted when viewing Comparison Lab or Sessions so video & canvases persist) */}
        <div
          className={`${
            isComparisonView || isSessionsView ? 'hidden' : 'grid'
          } grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_400px]`}
        >
          {/* Left Column: Live CV Canvas + Playback & Layer Controls */}
          <section
            id="viewport"
            aria-label="Live computer vision viewport"
            className="flex flex-col gap-3"
          >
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
                  setVideoInputState((prev) =>
                    transitionVideoState(prev, {
                      type: 'METADATA_LOADED',
                      metadata: meta,
                    }),
                  );
                  if (!meta.validDimensions) {
                    revokeUploadedUrl();
                    pendingUploadMetaRef.current = null;
                    setUploadedFileName(null);
                    clearDisplayCanvas();
                  }
                }}
                onLoadedData={() => {
                  if (sourceIdRef.current === 'upload') {
                    if (detectionMethodRef.current === 'classical') {
                      processClassicalFrame(false, true);
                    } else {
                      void runYoloxFrameAsync(false, true);
                    }
                  }
                }}
                onSeeked={(e) => {
                  if (sourceIdRef.current !== 'upload') return;
                  const seekTimeSec = e.currentTarget.currentTime;
                  runGenerationRef.current += 1;
                  classicalDetectorRef.current.reset();
                  motionRef.current.reset();
                  perfMonitorRef.current.markResumed();
                  setVideoInputState((prev) =>
                    transitionVideoState(prev, {
                      type: 'SEEK_COMPLETE',
                      timeSec: seekTimeSec,
                      wasPlaying: appStateRef.current === AppState.Running,
                    }),
                  );
                  if (detectionMethodRef.current === 'classical') {
                    processClassicalFrame(false, true);
                  } else {
                    void runYoloxFrameAsync(false, true);
                  }
                }}
                onEnded={() => {
                  if (sourceIdRef.current === 'upload') {
                    setAppState(AppState.Paused);
                    appStateRef.current = AppState.Paused;
                    setVideoInputState((prev) =>
                      transitionVideoState(prev, { type: 'ENDED' }),
                    );
                    void syncManagerRef.current.completeActiveSession(
                      buildCurrentSessionStats(),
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

              {/* Runtime error banner if an active stream or inference encounters an issue */}
              {streamError && (
                <div
                  role="alert"
                  className="absolute inset-x-4 bottom-4 flex items-center justify-between gap-4 rounded-lg border border-red-500/40 bg-red-950/90 px-4 py-3 text-sm text-red-100 backdrop-blur-sm"
                >
                  <span>{streamError}</span>
                  <button
                    type="button"
                    onClick={() => handleSelectDetectionMethod('classical')}
                    className="whitespace-nowrap shrink-0 rounded-md bg-red-500/20 px-3 py-1 text-xs font-semibold text-red-100 hover:bg-red-500/30"
                  >
                    Switch to Classical CV
                  </button>
                </div>
              )}
            </div>

            <PipelineControls
              appState={appState}
              detectionMethod={detectionMethod}
              yoloxReady={yoloxReady}
              yoloxStatus={modelState.status}
              sourceId={sourceId}
              uploadedFileName={uploadedFileName}
              videoMetadata={videoInputState.metadata}
              videoEnded={videoInputState.phase === 'ended'}
              webcamStatus={webcamStatus}
              overlays={overlays}
              canRecordComparison={frameIndex > 0}
              justRecordedNotice={justRecordedNotice}
              onToggleRun={handleToggleRun}
              onStepFrame={handleStepFrame}
              onReset={handleReset}
              onStopWebcam={() => handleStopWebcam(false)}
              onSelectDetectionMethod={handleSelectDetectionMethod}
              onSelectSource={handleSelectSource}
              onToggleOverlay={handleToggleOverlay}
              onRecordComparisonRun={handleRecordComparisonRun}
            />
          </section>

          {/* Right Column: Live Parameters & Counted Event Log */}
          <InspectorSidebar
            activeTab={inspectorTab}
            onChangeTab={(tab) => {
              setInspectorTab(tab);
              setActiveNav(tab);
            }}
            detectionMethod={detectionMethod}
            modelState={modelState}
            yoloxConfig={yoloxConfig}
            minTrackHits={minTrackHits}
            onUpdateYoloxConfig={handleUpdateYoloxConfig}
            onUpdateMinTrackHits={handleUpdateMinTrackHits}
            onRetryYoloxLoad={() => void initializeYoloxModel()}
            onLoadLocalOnnxFile={(file) => void handleLoadLocalOnnxFile(file)}
            onSwitchToClassical={() => handleSelectDetectionMethod('classical')}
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

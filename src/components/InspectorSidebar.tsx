import React, { useRef } from 'react';
import {
  Download,
  RotateCcw,
  Trash2,
  RefreshCw,
  FolderUp,
  AlertTriangle,
} from 'lucide-react';
import type {
  SceneMode,
  SceneModeOverride,
  SceneSettings,
} from '../core/config';
import type { CountedVehicleEvent, CrossingDirectionLabel } from '../core/tracker';
import type { PerfSnapshot } from '../core/perfMonitor';
import type { InspectorTab } from './TopBar';
import type {
  DetectionMethod,
  ExecutionProviderPreference,
  YoloxRuntimeConfig,
} from '../core/detection/VehicleDetector';
import type { ModelStateSnapshot } from '../core/detection/modelManager';
import {
  DEFAULT_ALLOWED_VEHICLE_CLASS_IDS,
  VEHICLE_CLASS_COLORS,
  VEHICLE_COCO_ID_MAP,
} from '../core/detection/cocoClasses';
import { formatFileSize } from '../core/videoValidator';

interface InspectorSidebarProps {
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  detectionMethod: DetectionMethod;
  modelState: ModelStateSnapshot;
  yoloxConfig: YoloxRuntimeConfig;
  minTrackHits: number;
  onUpdateYoloxConfig: (patch: Partial<YoloxRuntimeConfig>) => void;
  onUpdateMinTrackHits: (hits: number) => void;
  onRetryYoloxLoad: () => void;
  onLoadLocalOnnxFile: (file: File) => void;
  onSwitchToClassical: () => void;
  settings: SceneSettings;
  detectedMode: SceneMode;
  modeOverride: SceneModeOverride;
  onChangeModeOverride: (mode: SceneModeOverride) => void;
  onUpdateSetting: <K extends keyof SceneSettings>(
    key: K,
    value: SceneSettings[K],
  ) => void;
  onResetDefaults: () => void;
  events: CountedVehicleEvent[];
  onClearEvents: () => void;
  onExportCsv: () => void;
  perf: PerfSnapshot;
}

function formatDirection(dir: CrossingDirectionLabel): string {
  switch (dir) {
    case 'down':
      return '↓ down';
    case 'up':
      return '↑ up';
    case 'right':
      return '→ right';
    case 'left':
      return '← left';
  }
}

function formatModelStatus(status: ModelStateSnapshot['status']): {
  label: string;
  tone: string;
} {
  switch (status) {
    case 'ready':
      return { label: 'Ready', tone: 'text-emerald-400' };
    case 'running':
      return { label: 'Running', tone: 'text-emerald-300' };
    case 'downloading':
      return { label: 'Downloading', tone: 'text-sky-300' };
    case 'loading':
      return { label: 'Verifying', tone: 'text-sky-300' };
    case 'initializing':
      return { label: 'Initializing', tone: 'text-amber-300' };
    case 'error':
      return { label: 'Error', tone: 'text-red-400' };
    case 'disposed':
      return { label: 'Disposed', tone: 'text-slate-400' };
    default:
      return { label: 'Not Loaded', tone: 'text-slate-400' };
  }
}

export const InspectorSidebar: React.FC<InspectorSidebarProps> = ({
  activeTab,
  onChangeTab,
  detectionMethod,
  modelState,
  yoloxConfig,
  minTrackHits,
  onUpdateYoloxConfig,
  onUpdateMinTrackHits,
  onRetryYoloxLoad,
  onLoadLocalOnnxFile,
  onSwitchToClassical,
  settings,
  detectedMode,
  modeOverride,
  onChangeModeOverride,
  onUpdateSetting,
  onResetDefaults,
  events,
  onClearEvents,
  onExportCsv,
  perf,
}) => {
  const localModelInputRef = useRef<HTMLInputElement | null>(null);
  const isHorizontal = settings.lineOrientation === 'horizontal';
  const isYolox = detectionMethod === 'yolox';
  const statusInfo = formatModelStatus(modelState.status);
  const isModelBusy =
    modelState.status === 'downloading' ||
    modelState.status === 'loading' ||
    modelState.status === 'initializing';

  const handleToggleVehicleClass = (classId: number) => {
    const current = new Set(yoloxConfig.allowedClassIds);
    if (current.has(classId)) {
      if (current.size <= 1) return; // keep at least one vehicle class active
      current.delete(classId);
    } else {
      current.add(classId);
    }
    onUpdateYoloxConfig({ allowedClassIds: Array.from(current) });
  };

  return (
    <aside
      id="inspector"
      aria-label="Pipeline configuration and detection log"
      className="flex flex-col rounded-xl border border-slate-800/90 bg-[#111827] overflow-hidden lg:min-h-[640px]"
    >
      {/* Tab switcher */}
      <div
        role="tablist"
        aria-label="Inspector views"
        className="grid grid-cols-2 border-b border-slate-800/90 bg-[#0D131F] p-1.5 gap-1.5"
      >
        <button
          role="tab"
          type="button"
          aria-selected={activeTab === 'parameters'}
          onClick={() => onChangeTab('parameters')}
          className={`min-h-[36px] whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-emerald-400 ${
            activeTab === 'parameters'
              ? 'bg-slate-800 text-slate-50'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Parameters
        </button>
        <button
          role="tab"
          type="button"
          aria-selected={activeTab === 'detections'}
          onClick={() => onChangeTab('detections')}
          className={`min-h-[36px] whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-emerald-400 ${
            activeTab === 'detections'
              ? 'bg-slate-800 text-slate-50'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Event Log ({events.length})
        </button>
      </div>

      {activeTab === 'parameters' ? (
        <div role="tabpanel" className="flex flex-1 flex-col divide-y divide-slate-800/80">
          {isYolox ? (
            <>
              {/* YOLOX Model Lifecycle & Status Card */}
              <div data-testid="yolox-status-card" className="space-y-2.5 p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold text-slate-100 truncate">
                      {modelState.modelName}
                    </h2>
                    <p className="font-mono text-[11px] text-slate-400">
                      {modelState.inputWidth}×{modelState.inputHeight} ·{' '}
                      {formatFileSize(modelState.fileSizeBytes)} · Apache-2.0
                    </p>
                  </div>
                  <span
                    data-testid="yolox-status-label"
                    className={`font-mono text-xs font-semibold shrink-0 ${statusInfo.tone}`}
                  >
                    {statusInfo.label}
                  </span>
                </div>

                {/* Download / initialization progress bar */}
                {isModelBusy && (
                  <div className="space-y-1">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                      <div
                        className="h-full bg-sky-400 transition-all duration-150"
                        style={{
                          width: `${
                            modelState.downloadProgressPct !== null
                              ? Math.max(5, modelState.downloadProgressPct)
                              : 100
                          }%`,
                        }}
                      />
                    </div>
                    <p className="font-mono text-[11px] text-slate-400 tabular-nums">
                      {modelState.status === 'downloading'
                        ? `Downloading weights: ${formatFileSize(modelState.downloadedBytes)} / ${formatFileSize(modelState.fileSizeBytes)}${modelState.downloadProgressPct !== null ? ` (${modelState.downloadProgressPct}%)` : ''}`
                        : modelState.status === 'loading'
                          ? 'Verifying SHA-256 checksum...'
                          : 'Initializing ONNX Runtime session...'}
                    </p>
                  </div>
                )}

                {/* Active runtime provider & init readout */}
                <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-800 bg-[#0B0F17] px-2.5 py-2 font-mono text-[11px]">
                  <div>
                    <span className="text-slate-500">Provider</span>
                    <p
                      data-testid="yolox-provider"
                      className="mt-0.5 font-semibold text-slate-200"
                    >
                      {modelState.activeProvider === 'webgpu'
                        ? 'WebGPU'
                        : modelState.activeProvider === 'wasm'
                          ? 'WASM CPU'
                          : '—'}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Init Time</span>
                    <p className="mt-0.5 font-semibold text-slate-200 tabular-nums">
                      {modelState.initDurationMs !== null
                        ? `${Math.round(modelState.initDurationMs)} ms`
                        : '—'}
                    </p>
                  </div>
                </div>

                {modelState.providerNote && (
                  <p className="text-[11px] leading-relaxed text-amber-300/90">
                    {modelState.providerNote}
                  </p>
                )}

                {modelState.status === 'error' && modelState.errorMessage && (
                  <div
                    role="alert"
                    className="space-y-2 rounded-lg border border-red-500/40 bg-red-950/50 p-2.5 text-xs text-red-100"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-red-400 mt-0.5" />
                      <p className="leading-relaxed">{modelState.errorMessage}</p>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={onRetryYoloxLoad}
                        className="inline-flex items-center gap-1 rounded-md bg-red-500/20 px-2.5 py-1 text-[11px] font-semibold text-red-100 hover:bg-red-500/30"
                      >
                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                        <span>Retry</span>
                      </button>
                      <button
                        type="button"
                        onClick={onSwitchToClassical}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                      >
                        Switch to Classical CV
                      </button>
                    </div>
                  </div>
                )}

                {/* Local ONNX file loader + manual reload */}
                <div className="flex items-center gap-2">
                  <input
                    ref={localModelInputRef}
                    type="file"
                    accept=".onnx"
                    className="hidden"
                    aria-label="Load local YOLOX ONNX model file"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) {
                        onLoadLocalOnnxFile(file);
                        e.target.value = '';
                      }
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => localModelInputRef.current?.click()}
                    disabled={isModelBusy}
                    className="inline-flex min-h-[32px] flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 disabled:opacity-45"
                  >
                    <FolderUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Load Local .onnx</span>
                  </button>
                  {modelState.status === 'not_loaded' && (
                    <button
                      type="button"
                      onClick={onRetryYoloxLoad}
                      className="inline-flex min-h-[32px] items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1 text-xs font-semibold text-white hover:bg-sky-500"
                    >
                      Load Model
                    </button>
                  )}
                </div>
              </div>

              {/* YOLOX Runtime Parameters (live update without reloading session) */}
              <div className="space-y-2.5 p-3.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-slate-100">
                    YOLOX Configuration
                  </h2>
                  <div
                    role="group"
                    aria-label="Execution provider preference"
                    className="inline-flex rounded-md border border-slate-800 bg-[#0B0F17] p-0.5"
                  >
                    {(['auto', 'webgpu', 'wasm'] as ExecutionProviderPreference[]).map(
                      (pref) => {
                        const active = yoloxConfig.providerPreference === pref;
                        return (
                          <button
                            key={pref}
                            type="button"
                            aria-pressed={active}
                            onClick={() =>
                              onUpdateYoloxConfig({ providerPreference: pref })
                            }
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase transition-colors ${
                              active
                                ? 'bg-slate-800 text-sky-300'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            {pref}
                          </button>
                        );
                      },
                    )}
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between text-xs">
                    <label htmlFor="slider-yolox-conf" className="text-slate-300">
                      Confidence Threshold
                    </label>
                    <span className="font-mono text-slate-200 tabular-nums">
                      {yoloxConfig.confidenceThreshold.toFixed(2)}
                    </span>
                  </div>
                  <input
                    id="slider-yolox-conf"
                    type="range"
                    min={10}
                    max={90}
                    step={5}
                    value={Math.round(yoloxConfig.confidenceThreshold * 100)}
                    onChange={(e) =>
                      onUpdateYoloxConfig({
                        confidenceThreshold: Number(e.target.value) / 100,
                      })
                    }
                    className="mt-1 w-full cursor-pointer"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between text-xs">
                    <label htmlFor="slider-yolox-nms" className="text-slate-300">
                      NMS IoU Threshold
                    </label>
                    <span className="font-mono text-slate-200 tabular-nums">
                      {yoloxConfig.nmsIouThreshold.toFixed(2)}
                    </span>
                  </div>
                  <input
                    id="slider-yolox-nms"
                    type="range"
                    min={15}
                    max={85}
                    step={5}
                    value={Math.round(yoloxConfig.nmsIouThreshold * 100)}
                    onChange={(e) =>
                      onUpdateYoloxConfig({
                        nmsIouThreshold: Number(e.target.value) / 100,
                      })
                    }
                    className="mt-1 w-full cursor-pointer"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="slider-yolox-maxdet" className="text-slate-300">
                        Max Det
                      </label>
                      <span className="font-mono text-slate-200 tabular-nums">
                        {yoloxConfig.maxDetections}
                      </span>
                    </div>
                    <input
                      id="slider-yolox-maxdet"
                      type="range"
                      min={10}
                      max={200}
                      step={10}
                      value={yoloxConfig.maxDetections}
                      onChange={(e) =>
                        onUpdateYoloxConfig({
                          maxDetections: Number(e.target.value),
                        })
                      }
                      className="mt-1 w-full cursor-pointer"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="slider-min-hits" className="text-slate-300">
                        Min Hits
                      </label>
                      <span className="font-mono text-slate-200 tabular-nums">
                        {minTrackHits}f
                      </span>
                    </div>
                    <input
                      id="slider-min-hits"
                      type="range"
                      min={1}
                      max={5}
                      step={1}
                      value={minTrackHits}
                      onChange={(e) =>
                        onUpdateMinTrackHits(Number(e.target.value))
                      }
                      className="mt-1 w-full cursor-pointer"
                    />
                  </div>
                </div>

                {/* Frame sampling interval */}
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-300">Frame Sampling</span>
                  <div
                    role="group"
                    aria-label="Frame sampling interval"
                    className="inline-flex rounded-md border border-slate-800 bg-[#0B0F17] p-0.5"
                  >
                    {[1, 2, 3, 4].map((interval) => (
                      <button
                        key={interval}
                        type="button"
                        aria-pressed={yoloxConfig.frameInterval === interval}
                        onClick={() =>
                          onUpdateYoloxConfig({ frameInterval: interval })
                        }
                        className={`rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors ${
                          yoloxConfig.frameInterval === interval
                            ? 'bg-slate-800 text-sky-300'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        1/{interval}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Allowed COCO Vehicle Classes */}
                <div>
                  <span className="text-xs text-slate-300">Vehicle Classes (COCO)</span>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {DEFAULT_ALLOWED_VEHICLE_CLASS_IDS.map((classId) => {
                      const className = VEHICLE_COCO_ID_MAP[classId];
                      const enabled =
                        yoloxConfig.allowedClassIds.includes(classId);
                      const color = VEHICLE_CLASS_COLORS[className];
                      return (
                        <button
                          key={classId}
                          type="button"
                          aria-pressed={enabled}
                          onClick={() => handleToggleVehicleClass(classId)}
                          className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                            enabled
                              ? 'border-slate-600 bg-slate-800/90 text-slate-100'
                              : 'border-slate-800 bg-[#0B0F17] text-slate-500 hover:text-slate-300'
                          }`}
                        >
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{
                              backgroundColor: enabled ? color : '#475569',
                            }}
                            aria-hidden="true"
                          />
                          <span>{className}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </>
          ) : (
            /* Classical CV: Scene Mode Override */
            <div className="p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-100">
                  Scene Profile
                </span>
                <span className="font-mono text-xs text-slate-400">
                  Detected: {detectedMode}
                </span>
              </div>
              <div
                role="group"
                aria-label="Scene mode selection"
                className="mt-2 grid grid-cols-3 gap-1 rounded-lg border border-slate-800 bg-[#0B0F17] p-1"
              >
                {(['AUTO', 'DAY', 'NIGHT'] as const).map((option) => {
                  const active = modeOverride === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChangeModeOverride(option)}
                      className={`min-h-[30px] rounded-md text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-emerald-400 ${
                        active
                          ? 'bg-slate-800 text-slate-50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {option === 'AUTO'
                        ? 'Auto'
                        : option === 'DAY'
                          ? 'Day'
                          : 'Night'}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Shared Geometry Controls: Counting Line & ROI */}
          <div className="space-y-2.5 p-3.5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">
                Detection Geometry
              </h2>
              <div
                role="group"
                aria-label="Counting line orientation"
                className="inline-flex rounded-md border border-slate-800 bg-[#0B0F17] p-0.5"
              >
                {(['horizontal', 'vertical'] as const).map((orient) => {
                  const active = settings.lineOrientation === orient;
                  return (
                    <button
                      key={orient}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onUpdateSetting('lineOrientation', orient)}
                      className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-emerald-400 ${
                        active
                          ? 'bg-slate-800 text-slate-50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {orient === 'horizontal' ? 'Horizontal' : 'Vertical'}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="slider-line-pos" className="text-slate-300">
                  {isHorizontal ? 'Counting Line Y' : 'Counting Line X'}
                </label>
                <span className="font-mono text-slate-200 tabular-nums">
                  {Math.round(settings.lineRatio * 100)}%
                </span>
              </div>
              <input
                id="slider-line-pos"
                type="range"
                min={20}
                max={85}
                step={1}
                value={Math.round(settings.lineRatio * 100)}
                onChange={(e) =>
                  onUpdateSetting('lineRatio', Number(e.target.value) / 100)
                }
                className="mt-1 w-full cursor-pointer"
              />
            </div>

            <div>
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="slider-roi-start" className="text-slate-300">
                  ROI Top Boundary
                </label>
                <span className="font-mono text-slate-200 tabular-nums">
                  {Math.round(settings.roiStart * 100)}%
                </span>
              </div>
              <input
                id="slider-roi-start"
                type="range"
                min={5}
                max={Math.max(10, Math.round(settings.roiEnd * 100) - 15)}
                step={1}
                value={Math.round(settings.roiStart * 100)}
                onChange={(e) =>
                  onUpdateSetting('roiStart', Number(e.target.value) / 100)
                }
                className="mt-1 w-full cursor-pointer"
              />
            </div>

            <div>
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="slider-roi-end" className="text-slate-300">
                  ROI Bottom Boundary
                </label>
                <span className="font-mono text-slate-200 tabular-nums">
                  {Math.round(settings.roiEnd * 100)}%
                </span>
              </div>
              <input
                id="slider-roi-end"
                type="range"
                min={Math.min(90, Math.round(settings.roiStart * 100) + 15)}
                max={95}
                step={1}
                value={Math.round(settings.roiEnd * 100)}
                onChange={(e) =>
                  onUpdateSetting('roiEnd', Number(e.target.value) / 100)
                }
                className="mt-1 w-full cursor-pointer"
              />
            </div>
          </div>

          {/* Classical CV Segmentation & Tracking Parameters */}
          {!isYolox && (
            <div className="space-y-2.5 p-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-100">
                  Segmentation & Tracking
                </h2>
                <button
                  type="button"
                  aria-pressed={settings.detectShadows}
                  onClick={() =>
                    onUpdateSetting('detectShadows', !settings.detectShadows)
                  }
                  className={`rounded border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-emerald-400 ${
                    settings.detectShadows
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-[#0B0F17] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Shadows: {settings.detectShadows ? 'Suppress' : 'Off'}
                </button>
              </div>

              <div>
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="slider-var-thresh" className="text-slate-300">
                    Gaussian Threshold
                  </label>
                  <span className="font-mono text-slate-200 tabular-nums">
                    {settings.varThreshold}
                  </span>
                </div>
                <input
                  id="slider-var-thresh"
                  type="range"
                  min={10}
                  max={140}
                  step={5}
                  value={settings.varThreshold}
                  onChange={(e) =>
                    onUpdateSetting('varThreshold', Number(e.target.value))
                  }
                  className="mt-1 w-full cursor-pointer"
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="slider-min-area" className="text-slate-300">
                    Min Contour Area Ratio
                  </label>
                  <span className="font-mono text-slate-200 tabular-nums">
                    {settings.minAreaRatio.toFixed(4)}
                  </span>
                </div>
                <input
                  id="slider-min-area"
                  type="range"
                  min={5}
                  max={80}
                  step={5}
                  value={Math.round(settings.minAreaRatio * 10000)}
                  onChange={(e) =>
                    onUpdateSetting(
                      'minAreaRatio',
                      Number(e.target.value) / 10000,
                    )
                  }
                  className="mt-1 w-full cursor-pointer"
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="slider-track-dist" className="text-slate-300">
                    Max Match Distance
                  </label>
                  <span className="font-mono text-slate-200 tabular-nums">
                    {settings.maxTrackDistance} px
                  </span>
                </div>
                <input
                  id="slider-track-dist"
                  type="range"
                  min={25}
                  max={120}
                  step={5}
                  value={settings.maxTrackDistance}
                  onChange={(e) =>
                    onUpdateSetting('maxTrackDistance', Number(e.target.value))
                  }
                  className="mt-1 w-full cursor-pointer"
                />
              </div>

              <button
                type="button"
                onClick={onResetDefaults}
                className="inline-flex min-h-[34px] w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-emerald-400"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Restore {settings.mode === 'DAY' ? 'Day' : 'Night'} Defaults</span>
              </button>
            </div>
          )}

          {/* Measured Frame Pipeline Latency & Stage Readout */}
          <div className="p-3.5">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                Frame Pipeline Latency
              </h2>
              <span className="font-mono text-[11px] text-slate-500">
                Budget {perf.budgetMs} ms
              </span>
            </div>
            <div className="mt-2 grid grid-cols-4 gap-1.5 rounded-lg border border-slate-800 bg-[#0B0F17] p-2 text-center font-mono tabular-nums">
              <div>
                <p className="text-[10px] text-slate-500">Proc FPS</p>
                <p
                  data-testid="perf-fps"
                  className="mt-0.5 text-xs font-semibold text-emerald-400"
                >
                  {perf.processingFps.toFixed(1)}
                </p>
              </div>
              <div>
                <p className="text-[10px] text-slate-500">Avg ms</p>
                <p
                  data-testid="perf-avg-ms"
                  className="mt-0.5 text-xs font-semibold text-slate-200"
                >
                  {perf.avgFramePipelineMs.toFixed(1)}
                </p>
              </div>
              <div>
                <p className="text-[10px] text-slate-500">p95 ms</p>
                <p
                  data-testid="perf-p95-ms"
                  className="mt-0.5 text-xs font-semibold text-sky-300"
                >
                  {perf.p95FramePipelineMs.toFixed(1)}
                </p>
              </div>
              <div>
                <p className="text-[10px] text-slate-500">Est. Drops</p>
                <p
                  data-testid="perf-drops"
                  className={`mt-0.5 text-xs font-semibold ${
                    perf.estimatedDroppedFrames > 0 ? 'text-amber-300' : 'text-slate-300'
                  }`}
                >
                  {perf.estimatedDroppedFrames}
                </p>
              </div>
            </div>
            {isYolox && perf.yoloxStages ? (
              <div
                data-testid="perf-yolox-stages"
                className="mt-1.5 flex items-center justify-between px-1 font-mono text-[10px] text-sky-300/90 tabular-nums"
              >
                <span>Pre {perf.yoloxStages.preprocessMs.toFixed(1)}</span>
                <span>Inf {perf.yoloxStages.inferenceMs.toFixed(1)}</span>
                <span>Post {perf.yoloxStages.postprocessMs.toFixed(1)}</span>
                {perf.stages && (
                  <>
                    <span>Trk {perf.stages.trackingMs.toFixed(1)}</span>
                    <span>Rnd {perf.stages.renderingMs.toFixed(1)}ms</span>
                  </>
                )}
              </div>
            ) : (
              perf.stages && (
                <div
                  data-testid="perf-stages"
                  className="mt-1.5 flex items-center justify-between px-1 font-mono text-[10px] text-slate-400 tabular-nums"
                >
                  <span>Cap {perf.stages.captureMs.toFixed(1)}</span>
                  <span>Det {perf.stages.detectionMs.toFixed(1)}</span>
                  <span>Trk {perf.stages.trackingMs.toFixed(1)}</span>
                  <span>Ana {perf.stages.analyticsMs.toFixed(1)}</span>
                  <span>Rnd {perf.stages.renderingMs.toFixed(1)}ms</span>
                </div>
              )
            )}
          </div>
        </div>
      ) : (
        <div role="tabpanel" className="flex flex-1 flex-col">
          {/* Log toolbar */}
          <div className="flex items-center justify-between border-b border-slate-800/80 px-4 py-3">
            <span className="text-xs text-slate-400">
              Directional line-crossing events
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={events.length === 0}
                onClick={onExportCsv}
                className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>CSV</span>
              </button>
              <button
                type="button"
                disabled={events.length === 0}
                onClick={onClearEvents}
                aria-label="Clear event log"
                className="inline-flex min-h-[32px] items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-300 transition-colors hover:border-red-500/40 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Clear</span>
              </button>
            </div>
          </div>

          {/* Data grid or empty state */}
          {events.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
              <p className="text-sm font-medium text-slate-200">
                No vehicles counted yet
              </p>
              <p className="mt-1.5 max-w-[240px] text-xs leading-relaxed text-slate-400">
                Start the pipeline to track confirmed vehicles and record each
                directional crossing across the counting line.
              </p>
            </div>
          ) : (
            <div className="max-h-[540px] overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-[#0D131F] text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">ID</th>
                    <th className="px-2 py-2.5 font-medium">Class</th>
                    <th className="px-2 py-2.5 font-medium">Dir</th>
                    <th className="px-2 py-2.5 text-right font-medium">F#</th>
                    <th className="px-3 py-2.5 text-right font-medium">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                  {events.map((ev) => (
                    <tr
                      key={`${ev.id}-${ev.frame}`}
                      className="hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="px-3 py-2 font-semibold text-emerald-400">
                        #{ev.id}
                      </td>
                      <td className="px-2 py-2 text-slate-200">
                        <span>{ev.className === 'Moving Object' ? 'Obj' : ev.className}</span>
                        {ev.confidence !== undefined && (
                          <span className="ml-1 text-[10px] text-slate-400">
                            {Math.round(ev.confidence * 100)}%
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-sky-300">
                        {formatDirection(ev.direction)}
                      </td>
                      <td className="px-2 py-2 text-right text-slate-300">
                        {ev.frame}
                      </td>
                      <td className="px-3 py-2 text-right text-slate-400">
                        {ev.timestamp}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </aside>
  );
};

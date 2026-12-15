import React from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  StepForward,
  Camera,
  CameraOff,
  Upload,
  Moon,
  Sun,
  Layers,
  Eye,
  GitCommitHorizontal,
  SquareDashed,
  Activity,
  Film,
} from 'lucide-react';
import { AppState, type VideoSourceId } from '../core/config';
import type { WebcamStatus } from '../core/webcamState';
import {
  formatDuration,
  formatFileSize,
  type VideoMetadata,
} from '../core/videoValidator';
import type { OverlayOptions } from '../utils/uiDraw';

interface PipelineControlsProps {
  appState: AppState;
  sourceId: VideoSourceId;
  uploadedFileName: string | null;
  videoMetadata: VideoMetadata | null;
  videoEnded: boolean;
  webcamStatus: WebcamStatus;
  overlays: OverlayOptions;
  onToggleRun: () => void;
  onStepFrame: () => void;
  onReset: () => void;
  onStopWebcam: () => void;
  onSelectSource: (source: VideoSourceId) => void;
  onToggleOverlay: (key: keyof OverlayOptions) => void;
}

export const PipelineControls: React.FC<PipelineControlsProps> = ({
  appState,
  sourceId,
  uploadedFileName,
  videoMetadata,
  videoEnded,
  webcamStatus,
  overlays,
  onToggleRun,
  onStepFrame,
  onReset,
  onStopWebcam,
  onSelectSource,
  onToggleOverlay,
}) => {
  const primaryLabel =
    appState === AppState.Running
      ? 'Pause'
      : sourceId === 'upload' && videoEnded
        ? 'Restart'
        : appState === AppState.Paused
          ? 'Resume'
          : 'Start';

  const hasPlayableInput =
    sourceId === 'night_highway' ||
    sourceId === 'day_highway' ||
    sourceId === 'rush_hour' ||
    (sourceId === 'upload' && Boolean(uploadedFileName)) ||
    (sourceId === 'webcam' && webcamStatus === 'active');

  const isWebcamLive = sourceId === 'webcam' && webcamStatus === 'active';

  const sourceButtons: Array<{
    id: VideoSourceId;
    label: string;
    icon: React.ReactNode;
  }> = [
    {
      id: 'upload',
      label: 'Uploaded Video',
      icon: <Upload className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      id: 'night_highway',
      label: 'Night Highway',
      icon: <Moon className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      id: 'day_highway',
      label: 'Day Highway',
      icon: <Sun className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      id: 'rush_hour',
      label: 'Rush Hour',
      icon: <Activity className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      id: 'webcam',
      label: 'Use Webcam',
      icon: <Camera className="h-3.5 w-3.5" aria-hidden="true" />,
    },
  ];

  const overlayButtons: Array<{
    key: keyof OverlayOptions;
    label: string;
    icon: React.ReactNode;
  }> = [
    {
      key: 'showBoxes',
      label: 'Boxes',
      icon: <SquareDashed className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      key: 'showRoiAndLine',
      label: 'ROI & Line',
      icon: <GitCommitHorizontal className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      key: 'showFgMask',
      label: 'FG Mask',
      icon: <Layers className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      key: 'showTrails',
      label: 'Trails',
      icon: <Eye className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      key: 'showCanvasHud',
      label: 'Canvas HUD',
      icon: <Film className="h-3.5 w-3.5" aria-hidden="true" />,
    },
  ];

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-slate-800/90 bg-[#111827] p-3.5">
      {/* Row 1: Playback controls + Video stream source switcher */}
      <div className="flex flex-col gap-2.5 xl:flex-row xl:flex-wrap xl:items-center xl:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!hasPlayableInput}
            onClick={onToggleRun}
            className={`inline-flex min-h-[38px] items-center gap-2 whitespace-nowrap shrink-0 rounded-lg px-4 py-1.5 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 ${
              appState === AppState.Running
                ? 'bg-amber-500 text-slate-950 hover:bg-amber-400'
                : 'bg-emerald-600 text-white hover:bg-emerald-500'
            }`}
          >
            {appState === AppState.Running ? (
              <Pause className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Play className="h-4 w-4" aria-hidden="true" />
            )}
            <span>{primaryLabel}</span>
          </button>

          <button
            type="button"
            onClick={onStepFrame}
            disabled={!hasPlayableInput || appState === AppState.Running}
            className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
          >
            <StepForward className="h-4 w-4" aria-hidden="true" />
            <span>Step</span>
          </button>

          <button
            type="button"
            onClick={onReset}
            disabled={!hasPlayableInput}
            className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm font-medium text-slate-200 transition-colors hover:border-red-500/50 hover:bg-red-950/40 hover:text-red-200 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            <span>Reset</span>
          </button>

          {isWebcamLive && (
            <button
              type="button"
              onClick={onStopWebcam}
              className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-red-500/50 bg-red-950/60 px-3 py-1.5 text-sm font-semibold text-red-100 transition-colors hover:bg-red-900/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-400"
            >
              <CameraOff className="h-4 w-4" aria-hidden="true" />
              <span>Stop Webcam</span>
            </button>
          )}
        </div>

        {/* Stream source segmented control */}
        <div
          role="group"
          aria-label="Video stream source"
          className="grid grid-cols-2 gap-1 rounded-lg border border-slate-800 bg-[#0B0F17] p-1 sm:flex sm:flex-wrap sm:items-center"
        >
          {sourceButtons.map((btn) => {
            const active = sourceId === btn.id;
            return (
              <button
                key={btn.id}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectSource(btn.id)}
                className={`inline-flex min-h-[34px] items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-emerald-400 ${
                  btn.id === 'webcam' ? 'col-span-2 sm:col-span-1' : ''
                } ${
                  active
                    ? 'bg-slate-800 text-slate-50 shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {btn.icon}
                <span>{btn.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Row 2: Overlay layer toggles + active uploaded file metadata */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-slate-800/80 pt-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="font-medium shrink-0">Visualization Layers</span>
          {sourceId === 'upload' && uploadedFileName && (
            <>
              <span aria-hidden="true">·</span>
              <span
                data-testid="uploaded-file-name"
                className="max-w-[180px] truncate font-mono text-emerald-400"
              >
                {uploadedFileName}
              </span>
              {videoMetadata && videoMetadata.validDimensions && (
                <span
                  data-testid="uploaded-file-meta"
                  className="font-mono text-[11px] text-slate-400 tabular-nums"
                >
                  {videoMetadata.width}×{videoMetadata.height}
                  {videoMetadata.durationSec > 0
                    ? ` · ${formatDuration(videoMetadata.durationSec)}`
                    : ''}
                  {` · ${formatFileSize(videoMetadata.fileSizeBytes)}`}
                </span>
              )}
            </>
          )}
        </div>
        <div
          role="group"
          aria-label="Overlay layers"
          className="flex flex-wrap items-center gap-1.5"
        >
          {overlayButtons.map((item) => {
            const active = overlays[item.key];
            return (
              <button
                key={item.key}
                type="button"
                aria-pressed={active}
                onClick={() => onToggleOverlay(item.key)}
                className={`inline-flex min-h-[32px] items-center gap-1.5 whitespace-nowrap shrink-0 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-emerald-400 ${
                  active
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-800 bg-[#0B0F17] text-slate-400 hover:border-slate-700 hover:text-slate-200'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

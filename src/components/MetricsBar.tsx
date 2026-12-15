import React from 'react';
import { AppState, type SceneMode, type SceneModeOverride } from '../core/config';

interface MetricsBarProps {
  vehicleCount: number;
  sceneMode: SceneMode;
  modeOverride: SceneModeOverride;
  brightness: number;
  avgDensity: number;
  densityHistory: number[];
  activeTracks: number;
  frameIndex: number;
  appState: AppState;
}

export const MetricsBar: React.FC<MetricsBarProps> = ({
  vehicleCount,
  sceneMode,
  modeOverride,
  brightness,
  avgDensity,
  densityHistory,
  activeTracks,
  frameIndex,
  appState,
}) => {
  const stateLabel =
    appState === AppState.Running
      ? 'Running'
      : appState === AppState.Paused
        ? 'Paused'
        : 'Ready';

  const densityLabel =
    avgDensity > 0.35 ? 'Heavy' : avgDensity > 0.12 ? 'Moderate' : 'Light';

  // Build crisp inline SVG sparkline from the 10-frame densityHistory buffer
  const maxVal = Math.max(0.5, ...densityHistory);
  const sparkPoints = densityHistory
    .map((val, idx) => {
      const x =
        densityHistory.length <= 1
          ? 0
          : (idx / (densityHistory.length - 1)) * 72;
      const y = 22 - Math.min(1, val / maxVal) * 20;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <section
      aria-label="Pipeline telemetry"
      className="grid grid-cols-2 border border-slate-800/90 bg-[#111827] rounded-xl sm:grid-cols-4"
    >
      {/* Vehicles Counted */}
      <div className="border-b border-r border-slate-800/90 px-4 py-2.5 sm:border-b-0 sm:px-5">
        <p className="text-xs font-medium text-slate-400">Vehicles Counted</p>
        <div className="mt-0.5 flex items-baseline gap-2">
          <span
            data-testid="vehicle-count"
            className="font-mono text-2xl font-semibold text-emerald-400 tabular-nums"
          >
            {vehicleCount}
          </span>
          <span className="text-xs text-slate-400">crossed line</span>
        </div>
      </div>

      {/* Scene Mode */}
      <div className="border-b border-slate-800/90 px-4 py-2.5 sm:border-b-0 sm:border-r sm:px-5">
        <p className="text-xs font-medium text-slate-400">Scene Mode</p>
        <div className="mt-0.5 flex items-baseline gap-2">
          <span
            data-testid="scene-mode"
            className={`font-mono text-2xl font-semibold ${
              sceneMode === 'DAY' ? 'text-amber-300' : 'text-sky-300'
            }`}
          >
            {sceneMode}
          </span>
          <span className="hidden font-mono text-xs text-slate-400 tabular-nums md:inline">
            Luma {brightness.toFixed(1)} · {modeOverride === 'AUTO' ? 'Auto' : 'Manual'}
          </span>
        </div>
        <p className="mt-0.5 font-mono text-xs text-slate-400 tabular-nums md:hidden">
          Luma {brightness.toFixed(1)} · {modeOverride === 'AUTO' ? 'Auto' : 'Manual'}
        </p>
      </div>

      {/* Traffic Density */}
      <div className="border-r border-slate-800/90 px-4 py-2.5 sm:px-5">
        <p className="text-xs font-medium text-slate-400">Optical Flow Density</p>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span
              data-testid="traffic-density"
              className="font-mono text-xl font-semibold text-slate-100 tabular-nums sm:text-2xl"
            >
              {avgDensity.toFixed(4)}
            </span>
            <p className="text-xs text-slate-400">{densityLabel} flow</p>
          </div>
          <svg
            width="68"
            height="24"
            viewBox="0 0 74 26"
            className="hidden shrink-0 overflow-visible sm:block"
            aria-hidden="true"
          >
            <line
              x1="0"
              y1="23"
              x2="72"
              y2="23"
              stroke="#1E293B"
              strokeWidth="1"
            />
            {sparkPoints && (
              <polyline
                fill="none"
                stroke="#38BDF8"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={sparkPoints}
              />
            )}
          </svg>
        </div>
      </div>

      {/* Active Tracks & Pipeline State */}
      <div className="px-4 py-2.5 sm:px-5">
        <p className="text-xs font-medium text-slate-400">Active Tracks</p>
        <div className="mt-0.5 flex items-baseline gap-2">
          <span
            data-testid="active-tracks"
            className="font-mono text-2xl font-semibold text-slate-100 tabular-nums"
          >
            {activeTracks}
          </span>
          <span className="text-xs text-slate-400">in ROI</span>
          <span className="hidden font-mono text-xs text-slate-400 tabular-nums md:inline">
            · {stateLabel} · F{frameIndex}
          </span>
        </div>
        <p className="mt-0.5 font-mono text-xs text-slate-400 tabular-nums md:hidden">
          {stateLabel} · Frame {frameIndex}
        </p>
      </div>
    </section>
  );
};

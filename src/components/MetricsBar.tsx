import React from 'react';
import { AppState, type SceneMode, type SceneModeOverride } from '../core/config';
import type { CountingLineOrientation } from '../core/tracker';
import type { OccupancyLevel } from '../core/densityEstimator';

interface MetricsBarProps {
  vehicleCount: number;
  positiveDirectionCount: number;
  negativeDirectionCount: number;
  lineOrientation: CountingLineOrientation;
  sceneMode: SceneMode;
  modeOverride: SceneModeOverride;
  brightness: number;
  avgRoadOccupancyPct: number;
  occupancyLevel: OccupancyLevel;
  avgMotionIndex: number;
  motionHistory: number[];
  activeTracks: number;
  frameIndex: number;
  appState: AppState;
}

export const MetricsBar: React.FC<MetricsBarProps> = ({
  vehicleCount,
  positiveDirectionCount,
  negativeDirectionCount,
  lineOrientation,
  sceneMode,
  modeOverride,
  brightness,
  avgRoadOccupancyPct,
  occupancyLevel,
  avgMotionIndex,
  motionHistory,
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

  const posArrow = lineOrientation === 'horizontal' ? '↓' : '→';
  const negArrow = lineOrientation === 'horizontal' ? '↑' : '←';

  // Inline SVG sparkline from the 10-frame Motion Index buffer
  const maxVal = Math.max(0.5, ...motionHistory);
  const sparkPoints = motionHistory
    .map((val, idx) => {
      const x =
        motionHistory.length <= 1
          ? 0
          : (idx / (motionHistory.length - 1)) * 64;
      const y = 20 - Math.min(1, val / maxVal) * 18;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <section
      aria-label="Pipeline telemetry"
      className="grid grid-cols-2 border border-slate-800/90 bg-[#111827] rounded-xl lg:grid-cols-5"
    >
      {/* Vehicles Counted with directional breakdown */}
      <div className="border-b border-r border-slate-800/90 px-4 py-2.5 lg:border-b-0">
        <p className="text-xs font-medium text-slate-400">Vehicles Counted</p>
        <div className="mt-0.5 flex items-baseline gap-2">
          <span
            data-testid="vehicle-count"
            className="font-mono text-2xl font-semibold text-emerald-400 tabular-nums"
          >
            {vehicleCount}
          </span>
          <span
            data-testid="directional-count"
            className="font-mono text-xs text-slate-400 tabular-nums"
          >
            {posArrow} {positiveDirectionCount} · {negArrow} {negativeDirectionCount}
          </span>
        </div>
      </div>

      {/* Road Occupancy (%) — strictly foreground mask ratio within ROI */}
      <div className="border-b border-slate-800/90 px-4 py-2.5 lg:border-b-0 lg:border-r">
        <p className="text-xs font-medium text-slate-400">Road Occupancy</p>
        <div className="mt-0.5 flex items-baseline gap-2">
          <span
            data-testid="road-occupancy"
            className="font-mono text-2xl font-semibold text-sky-300 tabular-nums"
          >
            {avgRoadOccupancyPct.toFixed(1)}%
          </span>
          <span className="text-xs text-slate-400">{occupancyLevel} ROI</span>
        </div>
      </div>

      {/* Motion Index — spatial-temporal intensity gradient magnitude */}
      <div className="border-b border-r border-slate-800/90 px-4 py-2.5 lg:border-b-0">
        <p className="text-xs font-medium text-slate-400">Motion Index</p>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <div className="flex items-baseline gap-1.5 min-w-0">
            <span
              data-testid="motion-index"
              className="font-mono text-xl font-semibold text-slate-100 tabular-nums sm:text-2xl"
            >
              {avgMotionIndex.toFixed(3)}
            </span>
            <span className="hidden text-xs text-slate-500 xl:inline">idx</span>
          </div>
          <svg
            width="64"
            height="22"
            viewBox="0 0 66 24"
            className="hidden shrink-0 overflow-visible sm:block"
            aria-hidden="true"
          >
            <line
              x1="0"
              y1="21"
              x2="64"
              y2="21"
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

      {/* Scene Mode */}
      <div className="border-b border-slate-800/90 px-4 py-2.5 lg:border-b-0 lg:border-r">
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
          <span className="font-mono text-xs text-slate-400 tabular-nums">
            Luma {brightness.toFixed(0)} · {modeOverride === 'AUTO' ? 'Auto' : 'Manual'}
          </span>
        </div>
      </div>

      {/* Active Tracks & Pipeline State */}
      <div className="col-span-2 px-4 py-2.5 lg:col-span-1">
        <p className="text-xs font-medium text-slate-400">Active Tracks</p>
        <div className="mt-0.5 flex items-baseline gap-2">
          <span
            data-testid="active-tracks"
            className="font-mono text-2xl font-semibold text-slate-100 tabular-nums"
          >
            {activeTracks}
          </span>
          <span className="font-mono text-xs text-slate-400 tabular-nums">
            in ROI · {stateLabel} · F{frameIndex}
          </span>
        </div>
      </div>
    </section>
  );
};

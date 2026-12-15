import React from 'react';
import { AppState, type SceneMode, type SceneModeOverride } from '../core/config';
import type { CountingLineOrientation } from '../core/tracker';
import type { OccupancyLevel } from '../core/densityEstimator';
import type { VehicleClassName } from '../core/detection/cocoClasses';
import type {
  DetectionMethod,
  ExecutionProvider,
} from '../core/detection/VehicleDetector';
import type { PerfSnapshot } from '../core/perfMonitor';

interface MetricsBarProps {
  detectionMethod: DetectionMethod;
  vehicleCount: number;
  positiveDirectionCount: number;
  negativeDirectionCount: number;
  classCounts: Record<VehicleClassName, number>;
  lineOrientation: CountingLineOrientation;
  sceneMode: SceneMode;
  modeOverride: SceneModeOverride;
  brightness: number;
  avgRoadOccupancyPct: number | null;
  occupancyLevel: OccupancyLevel;
  avgMotionIndex: number | null;
  motionHistory: number[];
  perf: PerfSnapshot;
  activeProvider: ExecutionProvider | null;
  activeTracks: number;
  frameIndex: number;
  appState: AppState;
}

export const MetricsBar: React.FC<MetricsBarProps> = ({
  detectionMethod,
  vehicleCount,
  positiveDirectionCount,
  negativeDirectionCount,
  classCounts,
  lineOrientation,
  sceneMode,
  modeOverride,
  brightness,
  avgRoadOccupancyPct,
  occupancyLevel,
  avgMotionIndex,
  motionHistory,
  perf,
  activeProvider,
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

  // Inline SVG sparkline from the 10-frame Motion Index buffer (Classical CV)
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

  const isYolox = detectionMethod === 'yolox';

  return (
    <section
      aria-label="Pipeline telemetry"
      className="grid grid-cols-2 border border-slate-800/90 bg-[#111827] rounded-xl lg:grid-cols-5"
    >
      {/* Cell 1: Vehicles Counted with directional breakdown */}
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

      {/* Cell 2: Road Occupancy (%) — strictly foreground mask ratio within ROI (N/A in YOLOX) */}
      <div className="border-b border-slate-800/90 px-4 py-2.5 lg:border-b-0 lg:border-r">
        <p className="text-xs font-medium text-slate-400">Road Occupancy</p>
        <div className="mt-0.5 flex items-baseline gap-2">
          {avgRoadOccupancyPct !== null ? (
            <>
              <span
                data-testid="road-occupancy"
                className="font-mono text-2xl font-semibold text-sky-300 tabular-nums"
              >
                {avgRoadOccupancyPct.toFixed(1)}%
              </span>
              <span className="text-xs text-slate-400">{occupancyLevel} ROI</span>
            </>
          ) : (
            <>
              <span
                data-testid="road-occupancy"
                className="font-mono text-2xl font-semibold text-slate-500 tabular-nums"
              >
                N/A
              </span>
              <span className="text-xs text-slate-500">Classical CV only</span>
            </>
          )}
        </div>
      </div>

      {/* Cell 3: Motion Index (Classical) OR Vehicle Class Counts (YOLOX) */}
      <div className="border-b border-r border-slate-800/90 px-4 py-2.5 lg:border-b-0">
        {isYolox ? (
          <>
            <p className="text-xs font-medium text-slate-400">Vehicle Classes</p>
            <div
              data-testid="class-counts"
              className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-xs tabular-nums"
            >
              <span className="text-sky-300">Car {classCounts.Car}</span>
              <span className="text-orange-300">Trk {classCounts.Truck}</span>
              <span className="text-violet-300">Bus {classCounts.Bus}</span>
              <span className="text-amber-300">Moto {classCounts.Motorcycle}</span>
              <span className="text-emerald-300">Bike {classCounts.Bicycle}</span>
            </div>
          </>
        ) : (
          <>
            <p className="text-xs font-medium text-slate-400">Motion Index</p>
            <div className="mt-0.5 flex items-center justify-between gap-2">
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span
                  data-testid="motion-index"
                  className="font-mono text-xl font-semibold text-slate-100 tabular-nums sm:text-2xl"
                >
                  {(avgMotionIndex ?? 0).toFixed(3)}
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
          </>
        )}
      </div>

      {/* Cell 4: Scene Mode (Classical) OR YOLOX Runtime Throughput & Provider (YOLOX) */}
      <div className="border-b border-slate-800/90 px-4 py-2.5 lg:border-b-0 lg:border-r">
        {isYolox ? (
          <>
            <p className="text-xs font-medium text-slate-400">YOLOX Runtime</p>
            <div className="mt-0.5 flex items-baseline gap-2">
              <span
                data-testid="yolox-runtime-fps"
                className="font-mono text-2xl font-semibold text-sky-300 tabular-nums"
              >
                {perf.processingFps.toFixed(1)}
              </span>
              <span className="font-mono text-xs text-slate-400 tabular-nums">
                FPS · {activeProvider ? activeProvider.toUpperCase() : 'UNLOADED'}
                {perf.yoloxStages ? ` · ${perf.yoloxStages.inferenceMs.toFixed(0)}ms` : ''}
              </span>
            </div>
          </>
        ) : (
          <>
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
          </>
        )}
      </div>

      {/* Cell 5: Active Tracks & Pipeline State */}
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

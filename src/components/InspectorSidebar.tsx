import React from 'react';
import { Download, RotateCcw, Trash2 } from 'lucide-react';
import type {
  SceneMode,
  SceneModeOverride,
  SceneSettings,
} from '../core/config';
import type { CountedVehicleEvent, CrossingDirectionLabel } from '../core/tracker';
import type { PerfSnapshot } from '../core/perfMonitor';
import type { InspectorTab } from './TopBar';

interface InspectorSidebarProps {
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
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

export const InspectorSidebar: React.FC<InspectorSidebarProps> = ({
  activeTab,
  onChangeTab,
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
  const isHorizontal = settings.lineOrientation === 'horizontal';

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
          {/* Scene Mode Override */}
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

          {/* Geometry Controls: Counting Line & ROI */}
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

          {/* Adaptive Single-Gaussian & Hungarian Tracker Parameters */}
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
            {perf.stages && (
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
            <div className="max-h-[510px] overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-[#0D131F] text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="px-3.5 py-2.5 font-medium">ID</th>
                    <th className="px-2.5 py-2.5 font-medium">Dir</th>
                    <th className="px-2.5 py-2.5 text-right font-medium">Frame</th>
                    <th className="px-2.5 py-2.5 text-right font-medium">Hits</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                  {events.map((ev) => (
                    <tr
                      key={`${ev.id}-${ev.frame}`}
                      className="hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="px-3.5 py-2.5 font-semibold text-emerald-400">
                        #{ev.id}
                      </td>
                      <td className="px-2.5 py-2.5 text-sky-300">
                        {formatDirection(ev.direction)}
                      </td>
                      <td className="px-2.5 py-2.5 text-right text-slate-300">
                        {ev.frame}
                      </td>
                      <td className="px-2.5 py-2.5 text-right text-slate-300">
                        {ev.hits}f
                      </td>
                      <td className="px-3.5 py-2.5 text-right text-slate-400">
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

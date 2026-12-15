import React from 'react';
import { Download, RotateCcw, Trash2 } from 'lucide-react';
import type {
  SceneMode,
  SceneModeOverride,
  SceneSettings,
} from '../core/config';
import type { CountedVehicleEvent } from '../core/tracker';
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
}) => {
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
          <div className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-100">
                Scene Profile
              </span>
              <span className="font-mono text-xs text-slate-400">
                Detected: {detectedMode}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              Auto selects Day when mean brightness exceeds 60, otherwise Night.
            </p>
            <div
              role="group"
              aria-label="Scene mode selection"
              className="mt-2.5 grid grid-cols-3 gap-1 rounded-lg border border-slate-800 bg-[#0B0F17] p-1"
            >
              {(['AUTO', 'DAY', 'NIGHT'] as const).map((option) => {
                const active = modeOverride === option;
                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onChangeModeOverride(option)}
                    className={`min-h-[32px] rounded-md text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-emerald-400 ${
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
          <div className="space-y-3 p-4">
            <h2 className="text-sm font-semibold text-slate-100">
              Detection Geometry
            </h2>

            <div>
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="slider-line-y" className="text-slate-300">
                  Counting Line Y
                </label>
                <span className="font-mono text-slate-200 tabular-nums">
                  {Math.round(settings.lineRatio * 100)}%
                </span>
              </div>
              <input
                id="slider-line-y"
                type="range"
                min={25}
                max={85}
                step={1}
                value={Math.round(settings.lineRatio * 100)}
                onChange={(e) =>
                  onUpdateSetting('lineRatio', Number(e.target.value) / 100)
                }
                className="mt-1.5 w-full cursor-pointer"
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
                className="mt-1.5 w-full cursor-pointer"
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
                className="mt-1.5 w-full cursor-pointer"
              />
            </div>
          </div>

          {/* MOG2 & Tracker Parameters */}
          <div className="space-y-3 p-4">
            <h2 className="text-sm font-semibold text-slate-100">
              Segmentation & Tracking
            </h2>

            <div>
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="slider-var-thresh" className="text-slate-300">
                  Variance Threshold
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
                className="mt-1.5 w-full cursor-pointer"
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
                className="mt-1.5 w-full cursor-pointer"
              />
            </div>

            <div>
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="slider-track-dist" className="text-slate-300">
                  Euclidean Match Radius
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
                className="mt-1.5 w-full cursor-pointer"
              />
            </div>

            <button
              type="button"
              onClick={onResetDefaults}
              className="mt-1 inline-flex min-h-[36px] w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-emerald-400"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Restore {settings.mode === 'DAY' ? 'Day' : 'Night'} Defaults</span>
            </button>
          </div>
        </div>
      ) : (
        <div role="tabpanel" className="flex flex-1 flex-col">
          {/* Log toolbar */}
          <div className="flex items-center justify-between border-b border-slate-800/80 px-4 py-3">
            <span className="text-xs text-slate-400">
              Counted vehicle crossings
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
                Start the pipeline to track vehicles inside the ROI and record
                each crossing across the counting line.
              </p>
            </div>
          ) : (
            <div className="max-h-[470px] overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-[#0D131F] text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">ID</th>
                    <th className="px-3 py-2.5 font-medium">Mode</th>
                    <th className="px-3 py-2.5 text-right font-medium">Frame</th>
                    <th className="px-3 py-2.5 text-right font-medium">Life</th>
                    <th className="px-4 py-2.5 text-right font-medium">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                  {events.map((ev) => (
                    <tr
                      key={`${ev.id}-${ev.frame}`}
                      className="hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="px-4 py-2.5 font-semibold text-emerald-400">
                        #{ev.id}
                      </td>
                      <td className="px-3 py-2.5 text-slate-300">{ev.mode}</td>
                      <td className="px-3 py-2.5 text-right text-slate-300">
                        {ev.frame}
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-300">
                        {ev.life}f
                      </td>
                      <td className="px-4 py-2.5 text-right text-slate-400">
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

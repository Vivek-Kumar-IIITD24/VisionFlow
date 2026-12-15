import React from 'react';
import {
  Download,
  Trash2,
  BookmarkPlus,
  ScanSearch,
  Cpu,
  Info,
} from 'lucide-react';
import {
  COMPARISON_DISCLAIMER,
  generateOperationalFindings,
  type ComparisonRunRecord,
} from '../core/comparisonLab';
import type { DetectionMethod } from '../core/detection/VehicleDetector';
import { VEHICLE_CLASS_COLORS } from '../core/detection/cocoClasses';

interface ComparisonLabPanelProps {
  runs: ComparisonRunRecord[];
  activeMethod: DetectionMethod;
  currentSourceLabel: string;
  canRecordCurrent: boolean;
  onRecordCurrentRun: () => void;
  onStartMethodTest: (method: DetectionMethod) => void;
  onExportComparisonCsv: () => void;
  onDeleteRun: (id: string) => void;
  onClearRuns: () => void;
}

export const ComparisonLabPanel: React.FC<ComparisonLabPanelProps> = ({
  runs,
  activeMethod,
  currentSourceLabel,
  canRecordCurrent,
  onRecordCurrentRun,
  onStartMethodTest,
  onExportComparisonCsv,
  onDeleteRun,
  onClearRuns,
}) => {
  const latestClassical =
    runs.find((r) => r.method === 'classical') ?? null;
  const latestYolox = runs.find((r) => r.method === 'yolox') ?? null;

  const findings = generateOperationalFindings(latestClassical, latestYolox);

  // Chart scaling helpers (derived purely from real recorded run values)
  const maxLatency = Math.max(
    10,
    latestClassical?.p95FramePipelineMs ?? 0,
    latestYolox?.p95FramePipelineMs ?? 0,
    latestClassical?.avgFramePipelineMs ?? 0,
    latestYolox?.avgFramePipelineMs ?? 0,
  );
  const maxFps = Math.max(
    10,
    latestClassical?.processingFps ?? 0,
    latestYolox?.processingFps ?? 0,
  );

  const classKeys = ['Car', 'Truck', 'Bus', 'Motorcycle', 'Bicycle'] as const;
  const maxClassCount = Math.max(
    1,
    ...classKeys.map((k) => latestYolox?.classCounts[k] ?? 0),
  );

  return (
    <section
      id="comparison-lab"
      aria-label="Classical CV vs YOLOX AI Comparison Lab"
      className="flex flex-col gap-4"
    >
      {/* Header & Controlled Comparison Workflow */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-800/90 bg-[#111827] p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-base font-semibold text-slate-50">
            Comparison Lab — Classical CV vs YOLOX AI
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Active input: <span className="font-mono text-slate-200">{currentSourceLabel}</span>{' '}
            · Active detector:{' '}
            <span className="font-mono text-sky-300">
              {activeMethod === 'yolox' ? 'YOLOX AI' : 'Classical CV'}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!canRecordCurrent}
            onClick={onRecordCurrentRun}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Record Current Run</span>
          </button>

          <button
            type="button"
            onClick={() => onStartMethodTest('classical')}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-emerald-500/50 hover:text-emerald-200"
          >
            <ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Run Classical CV</span>
          </button>

          <button
            type="button"
            onClick={() => onStartMethodTest('yolox')}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-sky-500/50 hover:text-sky-200"
          >
            <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Run YOLOX AI</span>
          </button>

          <button
            type="button"
            disabled={runs.length === 0}
            onClick={onExportComparisonCsv}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Export CSV</span>
          </button>

          {runs.length > 0 && (
            <button
              type="button"
              onClick={onClearRuns}
              className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-red-500/40 hover:text-red-300"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Clear</span>
            </button>
          )}
        </div>
      </div>

      {/* Explicit Scientific Honesty Disclaimer */}
      <div
        data-testid="comparison-disclaimer"
        className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-950/25 px-4 py-2.5 text-xs text-amber-200"
      >
        <Info className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" aria-hidden="true" />
        <p>
          <span className="font-semibold">{COMPARISON_DISCLAIMER}</span> Differing
          detection and crossing counts reflect algorithmic differences between
          foreground motion segmentation and COCO object detection; no ground-truth
          precision, recall, or mAP is claimed without annotated labels.
        </p>
      </div>

      {/* Side-by-Side Table + Inline SVG Charts */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        {/* Side-by-Side Comparison Table */}
        <div className="overflow-x-auto rounded-xl border border-slate-800/90 bg-[#111827]">
          <div className="border-b border-slate-800/90 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-100">
              Latest Run Side-by-Side
            </h2>
          </div>
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 bg-[#0D131F] text-slate-400">
              <tr>
                <th className="px-4 py-2.5 font-medium">Metric</th>
                <th className="px-4 py-2.5 font-medium text-emerald-300">
                  Classical CV
                </th>
                <th className="px-4 py-2.5 font-medium text-sky-300">
                  YOLOX AI
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">Source</td>
                <td className="px-4 py-2 text-slate-200">
                  {latestClassical?.sourceLabel ?? '—'}
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestYolox?.sourceLabel ?? '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Model / Method
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestClassical?.modelName ?? 'Adaptive Single-Gaussian'}
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestYolox?.modelName ?? 'YOLOX-Tiny (416×416)'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Execution Provider
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestClassical?.executionProvider ?? '—'}
                </td>
                <td className="px-4 py-2 text-sky-300">
                  {latestYolox ? latestYolox.executionProvider.toUpperCase() : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Frames Processed
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestClassical ? latestClassical.framesProcessed : '—'}
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestYolox ? latestYolox.framesProcessed : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Processing FPS
                </td>
                <td className="px-4 py-2 text-emerald-300">
                  {latestClassical
                    ? `${latestClassical.processingFps.toFixed(1)} FPS`
                    : '—'}
                </td>
                <td className="px-4 py-2 text-sky-300">
                  {latestYolox
                    ? `${latestYolox.processingFps.toFixed(1)} FPS`
                    : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Avg / p95 Pipeline Latency
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestClassical
                    ? `${latestClassical.avgFramePipelineMs.toFixed(1)} / ${latestClassical.p95FramePipelineMs.toFixed(1)} ms`
                    : '—'}
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestYolox
                    ? `${latestYolox.avgFramePipelineMs.toFixed(1)} / ${latestYolox.p95FramePipelineMs.toFixed(1)} ms`
                    : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Avg Model Inference
                </td>
                <td className="px-4 py-2 text-slate-500">N/A</td>
                <td className="px-4 py-2 text-sky-300">
                  {latestYolox?.avgInferenceMs !== null &&
                  latestYolox?.avgInferenceMs !== undefined
                    ? `${latestYolox.avgInferenceMs.toFixed(1)} ms`
                    : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Model Init Time
                </td>
                <td className="px-4 py-2 text-slate-400">0 ms</td>
                <td className="px-4 py-2 text-slate-200">
                  {latestYolox?.modelInitMs !== null &&
                  latestYolox?.modelInitMs !== undefined
                    ? `${Math.round(latestYolox.modelInitMs)} ms`
                    : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Est. Dropped / Skipped
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestClassical ? latestClassical.estimatedDroppedFrames : '—'}
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestYolox ? latestYolox.estimatedDroppedFrames : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Total Detections (Cumulative)
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestClassical ? latestClassical.totalDetections : '—'}
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestYolox ? latestYolox.totalDetections : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Vehicles Counted (Pos / Neg)
                </td>
                <td className="px-4 py-2 text-emerald-300">
                  {latestClassical
                    ? `${latestClassical.totalCounted} (${latestClassical.positiveDirectionCount} / ${latestClassical.negativeDirectionCount})`
                    : '—'}
                </td>
                <td className="px-4 py-2 text-sky-300">
                  {latestYolox
                    ? `${latestYolox.totalCounted} (${latestYolox.positiveDirectionCount} / ${latestYolox.negativeDirectionCount})`
                    : '—'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Semantic Class Support
                </td>
                <td className="px-4 py-2 text-slate-400">
                  Unlabeled Moving Object
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestYolox
                    ? `Car ${latestYolox.classCounts.Car} · Trk ${latestYolox.classCounts.Truck} · Bus ${latestYolox.classCounts.Bus} · Moto ${latestYolox.classCounts.Motorcycle} · Bike ${latestYolox.classCounts.Bicycle}`
                    : 'Car / Truck / Bus / Moto / Bike'}
                </td>
              </tr>
              <tr>
                <td className="px-4 py-2 font-sans text-slate-300">
                  Road Occupancy (FG Mask)
                </td>
                <td className="px-4 py-2 text-slate-200">
                  {latestClassical?.avgRoadOccupancyPct !== null &&
                  latestClassical?.avgRoadOccupancyPct !== undefined
                    ? `${latestClassical.avgRoadOccupancyPct.toFixed(1)}%`
                    : '—'}
                </td>
                <td className="px-4 py-2 text-slate-500">N/A</td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* Visual Charts + Operational Findings */}
        <div className="flex flex-col gap-4">
          {/* Chart 1: Throughput & Latency */}
          <div className="rounded-xl border border-slate-800/90 bg-[#111827] p-4">
            <h2 className="text-sm font-semibold text-slate-100">
              Throughput & Latency Comparison
            </h2>
            <div className="mt-3 space-y-3 font-mono text-xs">
              <div>
                <div className="flex justify-between text-slate-400">
                  <span>Processing FPS (higher is faster)</span>
                  <span>
                    {latestClassical?.processingFps.toFixed(1) ?? '—'} vs{' '}
                    {latestYolox?.processingFps.toFixed(1) ?? '—'} FPS
                  </span>
                </div>
                <svg
                  viewBox="0 0 320 42"
                  className="mt-1.5 w-full h-10"
                  role="img"
                  aria-label="Processing FPS bar comparison"
                >
                  <text x="0" y="13" fill="#94A3B8" fontSize="10">
                    Classical
                  </text>
                  <rect x="64" y="4" width="248" height="12" rx="3" fill="#0B0F17" />
                  <rect
                    x="64"
                    y="4"
                    width={Math.max(
                      0,
                      ((latestClassical?.processingFps ?? 0) / maxFps) * 248,
                    )}
                    height="12"
                    rx="3"
                    fill="#10B981"
                  />
                  <text x="0" y="34" fill="#94A3B8" fontSize="10">
                    YOLOX
                  </text>
                  <rect x="64" y="25" width="248" height="12" rx="3" fill="#0B0F17" />
                  <rect
                    x="64"
                    y="25"
                    width={Math.max(
                      0,
                      ((latestYolox?.processingFps ?? 0) / maxFps) * 248,
                    )}
                    height="12"
                    rx="3"
                    fill="#38BDF8"
                  />
                </svg>
              </div>

              <div>
                <div className="flex justify-between text-slate-400">
                  <span>Avg Frame Pipeline Latency (ms)</span>
                  <span>
                    {latestClassical?.avgFramePipelineMs.toFixed(1) ?? '—'} vs{' '}
                    {latestYolox?.avgFramePipelineMs.toFixed(1) ?? '—'} ms
                  </span>
                </div>
                <svg
                  viewBox="0 0 320 42"
                  className="mt-1.5 w-full h-10"
                  role="img"
                  aria-label="Average frame pipeline latency bar comparison"
                >
                  <text x="0" y="13" fill="#94A3B8" fontSize="10">
                    Classical
                  </text>
                  <rect x="64" y="4" width="248" height="12" rx="3" fill="#0B0F17" />
                  <rect
                    x="64"
                    y="4"
                    width={Math.max(
                      0,
                      ((latestClassical?.avgFramePipelineMs ?? 0) / maxLatency) * 248,
                    )}
                    height="12"
                    rx="3"
                    fill="#10B981"
                  />
                  <text x="0" y="34" fill="#94A3B8" fontSize="10">
                    YOLOX
                  </text>
                  <rect x="64" y="25" width="248" height="12" rx="3" fill="#0B0F17" />
                  <rect
                    x="64"
                    y="25"
                    width={Math.max(
                      0,
                      ((latestYolox?.avgFramePipelineMs ?? 0) / maxLatency) * 248,
                    )}
                    height="12"
                    rx="3"
                    fill="#38BDF8"
                  />
                </svg>
              </div>
            </div>
          </div>

          {/* Chart 2: YOLOX Semantic Class Distribution */}
          <div className="rounded-xl border border-slate-800/90 bg-[#111827] p-4">
            <h2 className="text-sm font-semibold text-slate-100">
              YOLOX Counted Vehicle Classes
            </h2>
            <div className="mt-3 space-y-2 font-mono text-xs">
              {classKeys.map((cls) => {
                const count = latestYolox?.classCounts[cls] ?? 0;
                const pct = (count / maxClassCount) * 100;
                return (
                  <div key={cls} className="flex items-center gap-2">
                    <span className="w-20 text-slate-300 shrink-0">{cls}</span>
                    <div className="h-2.5 flex-1 overflow-hidden rounded bg-[#0B0F17]">
                      <div
                        className="h-full rounded transition-all"
                        style={{
                          width: `${count > 0 ? Math.max(4, pct) : 0}%`,
                          backgroundColor: VEHICLE_CLASS_COLORS[cls],
                        }}
                      />
                    </div>
                    <span className="w-8 text-right text-slate-200 tabular-nums">
                      {count}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Operational Findings */}
          <div className="rounded-xl border border-slate-800/90 bg-[#111827] p-4">
            <h2 className="text-sm font-semibold text-slate-100">
              Operational Findings
            </h2>
            <ul className="mt-2.5 space-y-2 text-xs leading-relaxed text-slate-300">
              {findings.map((line, i) => (
                <li key={i} className="flex gap-2">
                  <span className="text-sky-400 shrink-0">•</span>
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      {/* Recorded Session History */}
      {runs.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-slate-800/90 bg-[#111827]">
          <div className="border-b border-slate-800/90 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-100">
              Recorded Session Runs ({runs.length})
            </h2>
          </div>
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 bg-[#0D131F] text-slate-400">
              <tr>
                <th className="px-4 py-2 font-medium">Method</th>
                <th className="px-3 py-2 font-medium">Source</th>
                <th className="px-3 py-2 font-medium">Provider</th>
                <th className="px-3 py-2 text-right font-medium">Frames</th>
                <th className="px-3 py-2 text-right font-medium">FPS</th>
                <th className="px-3 py-2 text-right font-medium">Avg ms</th>
                <th className="px-3 py-2 text-right font-medium">Counted</th>
                <th className="px-3 py-2 font-medium">Sync</th>
                <th className="px-4 py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
              {runs.map((run) => {
                const syncState = run.syncStatus ?? 'local';
                const syncStyle =
                  syncState === 'saved'
                    ? 'text-emerald-300'
                    : syncState === 'pending'
                      ? 'text-amber-300'
                      : syncState === 'error'
                        ? 'text-red-300'
                        : 'text-slate-400';
                const syncLabel =
                  syncState === 'saved'
                    ? 'Saved'
                    : syncState === 'pending'
                      ? 'Pending'
                      : syncState === 'error'
                        ? 'Error'
                        : 'Local';
                return (
                  <tr key={run.id} className="hover:bg-slate-800/40">
                    <td className="px-4 py-2 font-semibold text-slate-100">
                      {run.method === 'yolox' ? 'YOLOX AI' : 'Classical CV'}
                    </td>
                    <td className="px-3 py-2 font-sans text-slate-300">
                      {run.sourceLabel}
                    </td>
                    <td className="px-3 py-2 text-slate-400">
                      {run.executionProvider.toUpperCase()}
                    </td>
                    <td className="px-3 py-2 text-right text-slate-300">
                      {run.framesProcessed}
                    </td>
                    <td className="px-3 py-2 text-right text-emerald-300">
                      {run.processingFps.toFixed(1)}
                    </td>
                    <td className="px-3 py-2 text-right text-slate-200">
                      {run.avgFramePipelineMs.toFixed(1)}
                    </td>
                    <td className="px-3 py-2 text-right text-sky-300">
                      {run.totalCounted}
                    </td>
                    <td className={`px-3 py-2 font-sans text-[11px] ${syncStyle}`}>
                      {syncLabel}
                    </td>
                    <td className="px-4 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => onDeleteRun(run.id)}
                        aria-label={`Delete run ${run.id}`}
                        className="text-slate-400 hover:text-red-300"
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};

import React, { useState } from 'react';
import {
  Database,
  RefreshCw,
  Trash2,
  Eye,
  CloudOff,
  CheckCircle2,
  Clock,
  AlertCircle,
  ShieldCheck,
} from 'lucide-react';
import type {
  BackendConnectionStatus,
  RecordPersistenceStatus,
  TrackedSessionRecord,
} from '../services/sessionSyncManager';
import type { SessionSummaryDto } from '../services/sessionService';
import { VEHICLE_CLASS_COLORS } from '../core/detection/cocoClasses';

interface SessionHistoryPanelProps {
  connectionStatus: BackendConnectionStatus;
  backendConfigured: boolean;
  pendingEventCount: number;
  pendingComparisonCount: number;
  pendingCompletionCount?: number;
  pendingDeleteCount?: number;
  lastSyncedAtIso: string | null;
  lastError: string | null;
  sessions: TrackedSessionRecord[];
  activeLocalSessionId: string | null;
  onCheckConnection: () => void;
  onRetrySync: () => void;
  onFetchSummary: (localId: string) => Promise<SessionSummaryDto | null>;
  onDeleteSession: (localId: string) => Promise<boolean | void>;
}

function PersistenceBadge({
  status,
  isActive,
}: {
  status: RecordPersistenceStatus;
  isActive: boolean;
}) {
  if (status === 'delete_pending') {
    return (
      <span
        data-status="delete_pending"
        className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/40"
      >
        <Clock className="h-3 w-3" aria-hidden="true" />
        Delete Pending
      </span>
    );
  }
  if (isActive && status === 'saved') {
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
        Active · Saved
      </span>
    );
  }
  switch (status) {
    case 'saved':
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
          Saved
        </span>
      );
    case 'pending':
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/30">
          <Clock className="h-3 w-3" aria-hidden="true" />
          Sync Pending
        </span>
      );
    case 'error':
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium bg-red-500/15 text-red-300 border border-red-500/30">
          <AlertCircle className="h-3 w-3" aria-hidden="true" />
          Sync Error
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium bg-slate-800 text-slate-300 border border-slate-700">
          <CloudOff className="h-3 w-3" aria-hidden="true" />
          Local Only
        </span>
      );
  }
}

function formatIsoTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export const SessionHistoryPanel: React.FC<SessionHistoryPanelProps> = ({
  connectionStatus,
  backendConfigured,
  pendingEventCount,
  pendingComparisonCount,
  pendingCompletionCount = 0,
  pendingDeleteCount = 0,
  lastSyncedAtIso,
  lastError,
  sessions,
  activeLocalSessionId,
  onCheckConnection,
  onRetrySync,
  onFetchSummary,
  onDeleteSession,
}) => {
  const [selectedLocalId, setSelectedLocalId] = useState<string | null>(null);
  const [remoteSummary, setRemoteSummary] = useState<SessionSummaryDto | null>(
    null,
  );
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const selectedSession =
    sessions.find((s) => s.localId === selectedLocalId) ?? sessions[0] ?? null;

  const handleInspect = async (session: TrackedSessionRecord) => {
    setSelectedLocalId(session.localId);
    setRemoteSummary(null);
    setSummaryError(null);

    if (
      !session.backendSessionId ||
      session.persistenceStatus === 'delete_pending'
    ) {
      return;
    }

    setLoadingSummary(true);
    try {
      const summary = await onFetchSummary(session.localId);
      setRemoteSummary(summary);
    } catch (err) {
      setSummaryError(
        err instanceof Error
          ? err.message
          : 'Unable to fetch server summary; showing local snapshot.',
      );
    } finally {
      setLoadingSummary(false);
    }
  };

  const handleDelete = async (localId: string) => {
    const confirmed = await onDeleteSession(localId);
    if (confirmed !== false && selectedLocalId === localId) {
      setSelectedLocalId(null);
      setRemoteSummary(null);
    }
  };

  const classKeys = [
    'Car',
    'Truck',
    'Bus',
    'Motorcycle',
    'Bicycle',
    'Moving Object',
  ] as const;

  const effectiveClassCounts: Record<string, number> =
    remoteSummary?.class_counts ??
    selectedSession?.classCounts ?? {
      Car: 0,
      Truck: 0,
      Bus: 0,
      Motorcycle: 0,
      Bicycle: 0,
      'Moving Object': 0,
    };

  return (
    <section
      id="session-history"
      aria-label="Analysis Session History and Persistence"
      className="flex flex-col gap-4"
    >
      {/* Header & Sync Controls */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-800/90 bg-[#111827] p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-base font-semibold text-slate-50">
            <Database className="h-4 w-4 text-emerald-400" aria-hidden="true" />
            <span>Session History &amp; Analytics Persistence</span>
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Status:{' '}
            <span className="font-mono uppercase text-slate-200">
              {connectionStatus}
            </span>
            {' · '}Pending queue:{' '}
            <span className="font-mono text-slate-200">
              {pendingEventCount} events, {pendingComparisonCount} comparisons
              {pendingCompletionCount > 0
                ? `, ${pendingCompletionCount} finalizations`
                : ''}
              {pendingDeleteCount > 0
                ? `, ${pendingDeleteCount} deletions`
                : ''}
            </span>
            {lastSyncedAtIso && (
              <>
                {' · '}Last synced:{' '}
                <span className="font-mono text-slate-300">
                  {formatIsoTime(lastSyncedAtIso)}
                </span>
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onCheckConnection}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Check Backend</span>
          </button>

          <button
            type="button"
            disabled={!backendConfigured}
            onClick={onRetrySync}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sync Pending</span>
          </button>
        </div>
      </div>

      {/* Security & Current-Tab Scope Note */}
      <div
        data-testid="session-scope-notice"
        className="flex items-start gap-2.5 rounded-lg border border-slate-800 bg-[#0D131F] px-4 py-2.5 text-xs text-slate-300"
      >
        <ShieldCheck
          className="mt-0.5 h-4 w-4 shrink-0 text-sky-400"
          aria-hidden="true"
        />
        <p className="leading-relaxed">
          <span className="font-semibold text-slate-100">
            Current-tab anonymous session history:
          </span>{' '}
          Video frames and YOLOX inference stay in your browser—only structured
          crossing events and performance summaries are synced. Anonymous session
          access tokens are kept strictly in JavaScript memory (never in
          localStorage or sessionStorage), so this list shows sessions from the
          current browser tab only. Reloading or closing the tab clears these
          in-memory tokens, and previously saved anonymous sessions cannot be
          rediscovered after a reload.
        </p>
      </div>

      {/* Offline / Error Banner */}
      {(connectionStatus === 'offline' || connectionStatus === 'error') && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-950/20 px-4 py-2.5 text-xs text-amber-200"
        >
          <CloudOff
            className="mt-0.5 h-4 w-4 shrink-0 text-amber-400"
            aria-hidden="true"
          />
          <div>
            <span className="font-semibold">
              {backendConfigured
                ? 'Backend currently unreachable — running in local-only mode.'
                : 'Backend API URL is not configured — running in local-only mode.'}
            </span>{' '}
            All Classical CV, YOLOX AI, tracking, counting, and CSV exports
            continue working normally without a server.
            {lastError && (
              <span className="ml-1 font-mono text-amber-300/90">
                ({lastError})
              </span>
            )}
          </div>
        </div>
      )}

      {/* Main Split: Session List + Selected Session Detail */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        {/* Session Table */}
        <div className="overflow-x-auto rounded-xl border border-slate-800/90 bg-[#111827]">
          <div className="border-b border-slate-800/90 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-100">
              Current Browser Sessions ({sessions.length})
            </h2>
          </div>

          {sessions.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-slate-400">
              No analysis sessions recorded yet. Start playback on an uploaded
              video, sample highway scenario, or opt-in webcam to record a
              session.
            </div>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 bg-[#0D131F] text-slate-400">
                <tr>
                  <th className="px-4 py-2 font-medium">Started</th>
                  <th className="px-3 py-2 font-medium">Source</th>
                  <th className="px-3 py-2 font-medium">Method</th>
                  <th className="px-3 py-2 text-right font-medium">Frames</th>
                  <th className="px-3 py-2 text-right font-medium">Counted</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-4 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                {sessions.map((session) => {
                  const isSelected =
                    selectedSession?.localId === session.localId;
                  const isActive = activeLocalSessionId === session.localId;
                  return (
                    <tr
                      key={session.localId}
                      className={
                        isSelected
                          ? 'bg-slate-800/50'
                          : 'hover:bg-slate-800/30'
                      }
                    >
                      <td className="px-4 py-2.5 text-slate-300 whitespace-nowrap">
                        {formatIsoTime(session.startedAtIso)}
                      </td>
                      <td className="px-3 py-2.5 font-sans text-slate-200 max-w-[160px] truncate">
                        {session.sourceLabel}
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={
                            session.detectorMethod === 'yolox'
                              ? 'text-sky-300'
                              : 'text-emerald-300'
                          }
                        >
                          {session.detectorMethod === 'yolox'
                            ? 'YOLOX AI'
                            : 'Classical CV'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-300">
                        {session.totalProcessedFrames}
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-100 font-semibold">
                        {session.totalCounted}
                      </td>
                      <td className="px-3 py-2.5 font-sans">
                        <PersistenceBadge
                          status={session.persistenceStatus}
                          isActive={isActive}
                        />
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleInspect(session)}
                            aria-label={`Inspect session ${session.sourceLabel}`}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] font-sans text-slate-200 hover:border-sky-500/50 hover:text-sky-200"
                          >
                            <Eye className="h-3 w-3" aria-hidden="true" />
                            <span>Detail</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDelete(session.localId)}
                            aria-label={
                              session.persistenceStatus === 'delete_pending'
                                ? `Retry delete session ${session.sourceLabel}`
                                : `Delete session ${session.sourceLabel}`
                            }
                            title={
                              session.persistenceStatus === 'delete_pending'
                                ? 'Retry server deletion'
                                : 'Delete session'
                            }
                            className="inline-flex items-center rounded border border-slate-700 bg-slate-900 p-1 text-slate-400 hover:border-red-500/40 hover:text-red-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Session Detail Card */}
        <div className="rounded-xl border border-slate-800/90 bg-[#111827] p-4">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <h2 className="text-sm font-semibold text-slate-100">
              Session Detail
            </h2>
            {selectedSession && (
              <PersistenceBadge
                status={selectedSession.persistenceStatus}
                isActive={activeLocalSessionId === selectedSession.localId}
              />
            )}
          </div>

          {!selectedSession ? (
            <p className="mt-6 text-xs text-slate-400">
              Select a session from the table to inspect persisted vehicle
              counts, class breakdowns, and pipeline performance metrics.
            </p>
          ) : (
            <div className="mt-3 space-y-4 text-xs">
              {selectedSession.persistenceStatus === 'delete_pending' && (
                <div
                  role="status"
                  className="rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] leading-relaxed text-amber-200"
                >
                  Server deletion is pending backend connectivity. This record
                  and its in-memory authorization token are retained in this tab
                  so deletion will retry automatically when you reconnect or
                  click <span className="font-semibold">Sync Pending</span>{' '}
                  (reloading the tab clears in-memory tokens).
                </div>
              )}
              {loadingSummary && (
                <p className="font-mono text-[11px] text-sky-300">
                  Loading live server summary…
                </p>
              )}
              {summaryError && (
                <p className="text-[11px] text-amber-300">{summaryError}</p>
              )}

              <dl className="grid grid-cols-2 gap-2.5 font-mono">
                <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-2.5">
                  <dt className="font-sans text-[11px] text-slate-400">
                    Source
                  </dt>
                  <dd className="mt-0.5 truncate font-sans text-slate-100">
                    {selectedSession.sourceLabel}
                  </dd>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-2.5">
                  <dt className="font-sans text-[11px] text-slate-400">
                    Engine / Provider
                  </dt>
                  <dd className="mt-0.5 truncate text-sky-300">
                    {selectedSession.detectorMethod === 'yolox'
                      ? `YOLOX (${selectedSession.executionProvider ?? 'unloaded'})`
                      : 'Classical (canvas-cpu)'}
                  </dd>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-2.5">
                  <dt className="font-sans text-[11px] text-slate-400">
                    Counted (Pos / Neg)
                  </dt>
                  <dd className="mt-0.5 text-emerald-300">
                    {remoteSummary?.total_counted ?? selectedSession.totalCounted}{' '}
                    (
                    {remoteSummary?.positive_direction_count ??
                      selectedSession.positiveDirectionCount}{' '}
                    /{' '}
                    {remoteSummary?.negative_direction_count ??
                      selectedSession.negativeDirectionCount}
                    )
                  </dd>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-2.5">
                  <dt className="font-sans text-[11px] text-slate-400">
                    Processing FPS / Avg ms
                  </dt>
                  <dd className="mt-0.5 text-slate-100">
                    {(
                      remoteSummary?.average_processing_fps ??
                      selectedSession.averageProcessingFps
                    ).toFixed(1)}{' '}
                    FPS ·{' '}
                    {(
                      remoteSummary?.average_pipeline_latency_ms ??
                      selectedSession.averagePipelineLatencyMs
                    ).toFixed(1)}{' '}
                    ms
                  </dd>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-2.5">
                  <dt className="font-sans text-[11px] text-slate-400">
                    p95 Latency / Est. Drops
                  </dt>
                  <dd className="mt-0.5 text-slate-200">
                    {(
                      remoteSummary?.p95_pipeline_latency_ms ??
                      selectedSession.p95PipelineLatencyMs
                    ).toFixed(1)}{' '}
                    ms ·{' '}
                    {remoteSummary?.estimated_dropped_frames ??
                      selectedSession.estimatedDroppedFrames}
                  </dd>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-2.5">
                  <dt className="font-sans text-[11px] text-slate-400">
                    Road Occupancy (ROI)
                  </dt>
                  <dd className="mt-0.5 text-slate-200">
                    {selectedSession.detectorMethod === 'yolox'
                      ? 'N/A (Classical CV only)'
                      : selectedSession.averageRoadOccupancyPct !== null
                        ? `${selectedSession.averageRoadOccupancyPct.toFixed(1)}%`
                        : '—'}
                  </dd>
                </div>
              </dl>

              {/* Class Breakdown */}
              <div>
                <h3 className="mb-2 text-xs font-semibold text-slate-200">
                  Vehicle Class Breakdown
                </h3>
                <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
                  {classKeys.map((cls) => (
                    <div
                      key={cls}
                      className="flex items-center justify-between rounded border border-slate-800/80 bg-[#0B0F17] px-2.5 py-1.5"
                    >
                      <span className="flex items-center gap-1.5 text-slate-300">
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{
                            backgroundColor: VEHICLE_CLASS_COLORS[cls],
                          }}
                        />
                        {cls}
                      </span>
                      <span className="text-slate-100">
                        {effectiveClassCounts[cls] ?? 0}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {selectedSession.backendSessionId && (
                <div className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-[11px] text-slate-400">
                  <div>
                    Backend ID:{' '}
                    <span className="text-slate-200">
                      {selectedSession.backendSessionId}
                    </span>
                  </div>
                  <div className="mt-0.5">
                    Persisted Events:{' '}
                    <span className="text-emerald-300">
                      {remoteSummary?.persisted_event_count ??
                        selectedSession.persistedEventCount}
                    </span>
                    {remoteSummary?.duration_seconds !== null &&
                      remoteSummary?.duration_seconds !== undefined && (
                        <>
                          {' · '}Duration:{' '}
                          <span className="text-slate-200">
                            {remoteSummary.duration_seconds.toFixed(1)} s
                          </span>
                        </>
                      )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

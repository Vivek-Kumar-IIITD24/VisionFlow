import React, { useRef } from 'react';
import { Upload, RefreshCw } from 'lucide-react';
import type { BackendConnectionStatus } from '../services/sessionSyncManager';

export type InspectorTab = 'parameters' | 'detections';
export type TopBarSection = 'live' | InspectorTab | 'comparison' | 'sessions';

interface TopBarProps {
  activeSection: TopBarSection;
  comparisonRunCount: number;
  sessionCount: number;
  connectionStatus: BackendConnectionStatus;
  pendingCount: number;
  onRetrySync: () => void;
  onSelectSection: (section: TopBarSection) => void;
  onUploadFile: (file: File) => void;
}

function getConnectionVisual(status: BackendConnectionStatus): {
  label: string;
  dotClass: string;
  textClass: string;
} {
  switch (status) {
    case 'connected':
      return {
        label: 'Connected',
        dotClass: 'bg-emerald-400',
        textClass: 'text-emerald-300',
      };
    case 'syncing':
      return {
        label: 'Syncing',
        dotClass: 'bg-sky-400 animate-pulse',
        textClass: 'text-sky-300',
      };
    case 'pending':
      return {
        label: 'Sync Pending',
        dotClass: 'bg-amber-400',
        textClass: 'text-amber-300',
      };
    case 'error':
      return {
        label: 'Sync Error',
        dotClass: 'bg-red-400',
        textClass: 'text-red-300',
      };
    default:
      return {
        label: 'Offline',
        dotClass: 'bg-slate-500',
        textClass: 'text-slate-400',
      };
  }
}

export const TopBar: React.FC<TopBarProps> = ({
  activeSection,
  comparisonRunCount,
  sessionCount,
  connectionStatus,
  pendingCount,
  onRetrySync,
  onSelectSection,
  onUploadFile,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onUploadFile(file);
      e.target.value = '';
    }
  };

  const navItems: Array<{ id: TopBarSection; label: string }> = [
    { id: 'live', label: 'Live Pipeline' },
    { id: 'parameters', label: 'Parameters' },
    { id: 'detections', label: 'Event Log' },
    {
      id: 'comparison',
      label:
        comparisonRunCount > 0
          ? `Comparison Lab (${comparisonRunCount})`
          : 'Comparison Lab',
    },
    {
      id: 'sessions',
      label: sessionCount > 0 ? `Sessions (${sessionCount})` : 'Sessions',
    },
  ];

  const conn = getConnectionVisual(connectionStatus);

  return (
    <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#0B0F17]/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
        {/* Zone 1: Brand wordmark + subtle honest backend status */}
        <div className="flex items-center gap-3 shrink-0">
          <a
            href="#viewport"
            onClick={(e) => {
              e.preventDefault();
              onSelectSection('live');
            }}
            className="whitespace-nowrap shrink-0 text-lg font-bold tracking-tight text-slate-50 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-emerald-400"
          >
            VisionFlow
          </a>

          <button
            type="button"
            data-testid="backend-status-indicator"
            data-status={connectionStatus}
            onClick={() => {
              if (
                connectionStatus === 'offline' ||
                connectionStatus === 'error' ||
                connectionStatus === 'pending'
              ) {
                onRetrySync();
              } else {
                onSelectSection('sessions');
              }
            }}
            title={
              pendingCount > 0
                ? `${conn.label} (${pendingCount} queued) — click to retry sync`
                : `Backend status: ${conn.label}`
            }
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-800 bg-[#111827] px-2 py-1 text-[11px] font-mono transition-colors hover:border-slate-700"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${conn.dotClass}`}
              aria-hidden="true"
            />
            <span className={conn.textClass}>{conn.label}</span>
            {pendingCount > 0 && (
              <span className="text-slate-400">({pendingCount})</span>
            )}
            {(connectionStatus === 'error' ||
              connectionStatus === 'pending') && (
              <RefreshCw
                className="h-2.5 w-2.5 text-slate-400"
                aria-hidden="true"
              />
            )}
          </button>
        </div>

        {/* Zone 2: Clean single-line text navigation */}
        <nav
          aria-label="Primary"
          className="hidden items-center gap-5 text-sm font-medium lg:flex"
        >
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectSection(item.id)}
              className={`whitespace-nowrap shrink-0 py-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-emerald-400 ${
                activeSection === item.id
                  ? 'text-slate-50 underline decoration-emerald-400 decoration-2 underline-offset-8'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        {/* Zone 3: Single primary CTA */}
        <div className="shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept="video/mp4,video/webm,video/quicktime,video/*"
            onChange={handleFileChange}
            className="hidden"
            aria-label="Upload traffic video file"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
          >
            <Upload className="h-4 w-4" aria-hidden="true" />
            <span>Upload Video</span>
          </button>
        </div>
      </div>

      {/* Mobile / Tablet workspace switcher (Live Pipeline vs Comparison Lab vs Sessions) */}
      <div className="flex items-center gap-1 border-t border-slate-800/80 px-4 py-1.5 lg:hidden">
        <button
          type="button"
          onClick={() => onSelectSection('live')}
          className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
            activeSection !== 'comparison' && activeSection !== 'sessions'
              ? 'bg-slate-800 text-slate-50'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Live Pipeline
        </button>
        <button
          type="button"
          onClick={() => onSelectSection('comparison')}
          className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
            activeSection === 'comparison'
              ? 'bg-slate-800 text-slate-50'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          {comparisonRunCount > 0
            ? `Compare (${comparisonRunCount})`
            : 'Compare'}
        </button>
        <button
          type="button"
          onClick={() => onSelectSection('sessions')}
          className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
            activeSection === 'sessions'
              ? 'bg-slate-800 text-slate-50'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          {sessionCount > 0 ? `Sessions (${sessionCount})` : 'Sessions'}
        </button>
      </div>
    </header>
  );
};

import React, { useRef } from 'react';
import { Upload } from 'lucide-react';

export type InspectorTab = 'parameters' | 'detections';

interface TopBarProps {
  activeSection: 'live' | InspectorTab;
  onSelectSection: (section: 'live' | InspectorTab) => void;
  onUploadFile: (file: File) => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeSection,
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

  return (
    <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#0B0F17]/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-8 px-4 py-3.5 sm:px-6">
        {/* Zone 1: Single-element brand wordmark */}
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

        {/* Zone 2: Clean single-line text navigation */}
        <nav
          aria-label="Primary"
          className="hidden items-center gap-6 text-sm font-medium md:flex"
        >
          <button
            type="button"
            onClick={() => onSelectSection('live')}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-emerald-400 ${
              activeSection === 'live'
                ? 'text-slate-50 underline decoration-emerald-400 decoration-2 underline-offset-8'
                : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            Live Pipeline
          </button>
          <button
            type="button"
            onClick={() => onSelectSection('parameters')}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-emerald-400 ${
              activeSection === 'parameters'
                ? 'text-slate-50 underline decoration-emerald-400 decoration-2 underline-offset-8'
                : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            Parameters
          </button>
          <button
            type="button"
            onClick={() => onSelectSection('detections')}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-emerald-400 ${
              activeSection === 'detections'
                ? 'text-slate-50 underline decoration-emerald-400 decoration-2 underline-offset-8'
                : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            Event Log
          </button>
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
            className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
          >
            <Upload className="h-4 w-4" aria-hidden="true" />
            <span>Upload Video</span>
          </button>
        </div>
      </div>
    </header>
  );
};

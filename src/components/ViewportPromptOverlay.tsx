import React, { useRef, useState } from 'react';
import {
  Camera,
  CameraOff,
  Upload,
  Moon,
  Sun,
  Activity,
  ShieldAlert,
  AlertTriangle,
} from 'lucide-react';
import type { VideoSourceId } from '../core/config';
import type { WebcamErrorInfo, WebcamStatus } from '../core/webcamState';

interface ViewportPromptOverlayProps {
  sourceId: VideoSourceId;
  hasUploadedVideo: boolean;
  uploadError: string | null;
  webcamStatus: WebcamStatus;
  webcamError: WebcamErrorInfo | null;
  onUploadFile: (file: File) => void;
  onSelectSource: (source: VideoSourceId) => void;
  onEnableWebcam: () => void;
  onCancelWebcam: () => void;
}

export const ViewportPromptOverlay: React.FC<ViewportPromptOverlayProps> = ({
  sourceId,
  hasUploadedVideo,
  uploadError,
  webcamStatus,
  webcamError,
  onUploadFile,
  onSelectSource,
  onEnableWebcam,
  onCancelWebcam,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const showUploadPrompt = sourceId === 'upload' && !hasUploadedVideo;
  const showWebcamPrompt = sourceId === 'webcam' && webcamStatus !== 'active';

  if (!showUploadPrompt && !showWebcamPrompt) {
    return null;
  }

  const handleFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onUploadFile(file);
      e.target.value = '';
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onUploadFile(file);
    }
  };

  if (showUploadPrompt) {
    return (
      <div
        data-testid="upload-prompt"
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className={`relative z-10 flex flex-col items-center justify-center px-5 py-7 text-center transition-colors sm:absolute sm:inset-0 sm:p-6 ${
          isDragging
            ? 'bg-emerald-950/75 ring-2 ring-inset ring-emerald-400'
            : 'bg-[#0B0F17]/95 sm:bg-[#0B0F17]/92'
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.m4v,.ogg,.mkv,video/*"
          onChange={handleFilePick}
          className="hidden"
          aria-label="Choose a traffic video file"
        />

        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-800 bg-[#111827] text-emerald-400 sm:h-12 sm:w-12">
          <Upload className="h-5 w-5" aria-hidden="true" />
        </div>

        <h1 className="mt-3.5 max-w-md text-lg font-semibold tracking-tight text-slate-50 sm:mt-4 sm:text-2xl">
          Upload a traffic video to analyze
        </h1>
        <p className="mt-2 max-w-md text-xs leading-relaxed text-slate-400 sm:text-sm">
          Drop an MP4, WebM, or MOV file here to run adaptive background
          subtraction, Hungarian multi-object tracking, and ROI occupancy
          analysis. Camera access is optional and never requested on load.
        </p>

        {uploadError && (
          <div
            role="alert"
            data-testid="upload-error"
            className="mt-3 flex max-w-md items-start gap-2 rounded-lg border border-red-500/40 bg-red-950/70 px-3.5 py-2.5 text-left text-xs text-red-100"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-300" aria-hidden="true" />
            <span>{uploadError}</span>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5 sm:mt-5 sm:gap-3">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap rounded-lg bg-emerald-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
          >
            <Upload className="h-4 w-4" aria-hidden="true" />
            <span>Select Video File</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectSource('webcam')}
            className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap rounded-lg border border-slate-700 bg-[#111827] px-4 py-2 text-sm font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
          >
            <Camera className="h-4 w-4" aria-hidden="true" />
            <span>Use Webcam</span>
          </button>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-x-3 gap-y-2 border-t border-slate-800/80 pt-3.5 text-xs text-slate-400 sm:mt-6 sm:pt-4">
          <span>Or test a built-in highway sample:</span>
          <button
            type="button"
            onClick={() => onSelectSource('night_highway')}
            className="inline-flex items-center gap-1 font-medium text-sky-300 hover:text-sky-200 hover:underline focus-visible:outline-2 focus-visible:outline-emerald-400"
          >
            <Moon className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Night Highway</span>
          </button>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            onClick={() => onSelectSource('day_highway')}
            className="inline-flex items-center gap-1 font-medium text-amber-300 hover:text-amber-200 hover:underline focus-visible:outline-2 focus-visible:outline-emerald-400"
          >
            <Sun className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Day Highway</span>
          </button>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            onClick={() => onSelectSource('rush_hour')}
            className="inline-flex items-center gap-1 font-medium text-emerald-300 hover:text-emerald-200 hover:underline focus-visible:outline-2 focus-visible:outline-emerald-400"
          >
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Rush Hour</span>
          </button>
        </div>
      </div>
    );
  }

  // Webcam Opt-In, Requesting, Denied, or Error State
  const isDeniedOrError = webcamStatus === 'denied' || webcamStatus === 'error';

  return (
    <div
      data-testid="webcam-prompt"
      data-webcam-status={webcamStatus}
      className="relative z-10 flex flex-col items-center justify-center bg-[#0B0F17]/95 px-5 py-7 text-center sm:absolute sm:inset-0 sm:bg-[#0B0F17]/94 sm:p-6"
    >
      <div
        className={`flex h-12 w-12 items-center justify-center rounded-xl border ${
          isDeniedOrError
            ? 'border-amber-500/40 bg-amber-950/40 text-amber-300'
            : 'border-slate-800 bg-[#111827] text-sky-300'
        }`}
      >
        {isDeniedOrError ? (
          <ShieldAlert className="h-5 w-5" aria-hidden="true" />
        ) : webcamStatus === 'requesting' ? (
          <Camera className="h-5 w-5" aria-hidden="true" />
        ) : (
          <CameraOff className="h-5 w-5" aria-hidden="true" />
        )}
      </div>

      {isDeniedOrError && webcamError ? (
        <>
          <h2 className="mt-4 text-lg font-semibold text-slate-50 sm:text-xl">
            {webcamError.title}
          </h2>
          <p
            role="status"
            className="mt-2 max-w-md text-sm leading-relaxed text-slate-300"
          >
            {webcamError.message}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={onCancelWebcam}
              className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap rounded-lg bg-emerald-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              <span>Continue with Uploaded Video</span>
            </button>
            <button
              type="button"
              onClick={onEnableWebcam}
              className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap rounded-lg border border-slate-700 bg-[#111827] px-4 py-2 text-sm font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
            >
              <Camera className="h-4 w-4" aria-hidden="true" />
              <span>Try Again</span>
            </button>
          </div>
        </>
      ) : webcamStatus === 'requesting' ? (
        <>
          <h2 className="mt-4 text-lg font-semibold text-slate-50 sm:text-xl">
            Requesting camera access
          </h2>
          <p className="mt-2 max-w-md text-sm leading-relaxed text-slate-400">
            Approve the browser permission prompt to start live webcam analysis,
            or cancel to return to uploaded video processing.
          </p>
          <div className="mt-5 flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={onCancelWebcam}
              className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap rounded-lg border border-slate-700 bg-[#111827] px-4 py-2 text-sm font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-emerald-400"
            >
              <span>Cancel</span>
            </button>
          </div>
        </>
      ) : (
        <>
          <h2 className="mt-4 text-lg font-semibold text-slate-50 sm:text-xl">
            Webcam mode is ready
          </h2>
          <p className="mt-2 max-w-md text-sm leading-relaxed text-slate-400">
            Camera access is optional. Click Enable Webcam when you are ready to
            grant permission, and stop the stream anytime to release your camera.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={onEnableWebcam}
              className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap rounded-lg bg-emerald-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
            >
              <Camera className="h-4 w-4" aria-hidden="true" />
              <span>Enable Webcam</span>
            </button>
            <button
              type="button"
              onClick={onCancelWebcam}
              className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap rounded-lg border border-slate-700 bg-[#111827] px-4 py-2 text-sm font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
            >
              <span>Back to Uploaded Video</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
};

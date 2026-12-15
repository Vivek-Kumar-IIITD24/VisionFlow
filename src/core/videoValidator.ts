/**
 * Pure video upload validation, media error classification, metadata extraction,
 * and playback state transition helpers.
 *
 * Kept DOM-independent so all edge cases (empty files, oversized files,
 * unsupported extensions/codecs, corrupt streams, seek resets, end-of-video
 * restarts) can be deterministically unit tested under Node.js.
 */

export const MAX_VIDEO_FILE_BYTES = 500 * 1024 * 1024; // 500 MB browser processing cap

export const ALLOWED_VIDEO_EXTENSIONS = [
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.ogg',
  '.ogv',
  '.mkv',
] as const;

export type VideoValidationErrorCode =
  | 'empty_file'
  | 'file_too_large'
  | 'unsupported_type';

export type VideoValidationResult =
  | { valid: true }
  | { valid: false; code: VideoValidationErrorCode; message: string };

export interface VideoFileLike {
  name: string;
  size: number;
  type: string;
}

export interface VideoMetadata {
  fileName: string;
  fileSizeBytes: number;
  width: number;
  height: number;
  durationSec: number;
  validDimensions: boolean;
}

export interface VideoElementMetadataLike {
  videoWidth: number;
  videoHeight: number;
  duration: number;
}

export type VideoMediaErrorCode =
  | 'aborted'
  | 'network'
  | 'corrupt_decode'
  | 'unsupported_codec'
  | 'unknown';

export interface VideoMediaErrorInfo {
  code: VideoMediaErrorCode;
  message: string;
  recoverable: boolean;
}

export type VideoPlaybackPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'seeking'
  | 'ended'
  | 'error';

export interface VideoInputState {
  phase: VideoPlaybackPhase;
  metadata: VideoMetadata | null;
  errorMessage: string | null;
  needsCvReset: boolean;
  currentTimeSec: number;
}

export type VideoInputAction =
  | { type: 'LOAD_START' }
  | { type: 'VALIDATION_FAILED'; message: string }
  | { type: 'METADATA_LOADED'; metadata: VideoMetadata }
  | { type: 'PLAY' }
  | { type: 'PAUSE' }
  | { type: 'SEEK_START'; timeSec: number }
  | { type: 'SEEK_COMPLETE'; timeSec: number; wasPlaying: boolean }
  | { type: 'ENDED' }
  | { type: 'RESTART' }
  | { type: 'CV_RESET_APPLIED' }
  | { type: 'MEDIA_ERROR'; message: string }
  | { type: 'CLEAR_FILE' };

function getLowercaseExtension(fileName: string): string {
  const trimmed = fileName.trim().toLowerCase();
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return '';
  return trimmed.slice(dotIdx);
}

/**
 * Validates a user-selected video file before creating an Object URL.
 */
export function validateVideoFile(file: VideoFileLike): VideoValidationResult {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      valid: false,
      code: 'empty_file',
      message: 'Selected file is empty (0 bytes). Choose a valid MP4, WebM, or MOV video file.',
    };
  }

  if (file.size > MAX_VIDEO_FILE_BYTES) {
    return {
      valid: false,
      code: 'file_too_large',
      message: `Video file is ${formatFileSize(file.size)}, which exceeds the ${formatFileSize(MAX_VIDEO_FILE_BYTES)} browser processing limit.`,
    };
  }

  const mime = (file.type || '').trim().toLowerCase();
  const ext = getLowercaseExtension(file.name || '');
  const hasAllowedExt = (ALLOWED_VIDEO_EXTENSIONS as readonly string[]).includes(ext);

  if (mime.length > 0) {
    if (mime.startsWith('video/')) {
      return { valid: true };
    }
    if (mime === 'application/octet-stream' && hasAllowedExt) {
      return { valid: true };
    }
    return {
      valid: false,
      code: 'unsupported_type',
      message: `Unsupported file type (${mime}). Upload an MP4, WebM, MOV, M4V, OGG, or MKV video.`,
    };
  }

  if (hasAllowedExt) {
    return { valid: true };
  }

  return {
    valid: false,
    code: 'unsupported_type',
    message: `Unsupported file format${ext ? ` (${ext})` : ''}. Upload an MP4, WebM, MOV, M4V, OGG, or MKV video.`,
  };
}

/**
 * Maps HTMLMediaElement MediaError numeric codes (1-4) to user-facing messages.
 */
export function classifyVideoMediaError(
  errorCode: number | null | undefined,
  detail?: string
): VideoMediaErrorInfo {
  const suffix = detail && detail.trim().length > 0 ? ` (${detail.trim()})` : '';
  switch (errorCode) {
    case 1: // MEDIA_ERR_ABORTED
      return {
        code: 'aborted',
        message: `Video loading was interrupted before playback started.${suffix}`,
        recoverable: true,
      };
    case 2: // MEDIA_ERR_NETWORK
      return {
        code: 'network',
        message: `Could not read the video file from local storage. Try selecting the file again.${suffix}`,
        recoverable: true,
      };
    case 3: // MEDIA_ERR_DECODE
      return {
        code: 'corrupt_decode',
        message: `Video file appears corrupt or truncated and could not be decoded by the browser.${suffix}`,
        recoverable: false,
      };
    case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
      return {
        code: 'unsupported_codec',
        message: `Unsupported video codec or container format. Re-encode as H.264/MP4 or VP9/WebM and try again.${suffix}`,
        recoverable: false,
      };
    default:
      return {
        code: 'unknown',
        message: `Unable to decode the selected video file.${suffix}`,
        recoverable: false,
      };
  }
}

/**
 * Extracts and validates video dimensions and duration from an HTMLVideoElement-like object.
 */
export function extractVideoMetadata(
  videoLike: VideoElementMetadataLike,
  fileName: string,
  fileSizeBytes: number
): VideoMetadata {
  const width =
    Number.isFinite(videoLike.videoWidth) && videoLike.videoWidth > 0
      ? Math.floor(videoLike.videoWidth)
      : 0;
  const height =
    Number.isFinite(videoLike.videoHeight) && videoLike.videoHeight > 0
      ? Math.floor(videoLike.videoHeight)
      : 0;
  const durationSec =
    Number.isFinite(videoLike.duration) && videoLike.duration > 0 ? videoLike.duration : 0;

  return {
    fileName,
    fileSizeBytes: Math.max(0, Math.floor(fileSizeBytes || 0)),
    width,
    height,
    durationSec,
    validDimensions: width > 0 && height > 0,
  };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const totalSec = Math.round(seconds);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
  }
  return `${mins}:${pad2(secs)}`;
}

export function createInitialVideoInputState(): VideoInputState {
  return {
    phase: 'idle',
    metadata: null,
    errorMessage: null,
    needsCvReset: false,
    currentTimeSec: 0,
  };
}

/**
 * Deterministic state transitions for uploaded video lifecycle, including
 * seek invalidation (triggering background model + motion reset), end-of-video
 * handling, and clean restart/clear transitions.
 */
export function transitionVideoState(
  state: VideoInputState,
  action: VideoInputAction
): VideoInputState {
  switch (action.type) {
    case 'LOAD_START':
      return {
        phase: 'loading',
        metadata: null,
        errorMessage: null,
        needsCvReset: true,
        currentTimeSec: 0,
      };
    case 'VALIDATION_FAILED':
      return {
        phase: 'error',
        metadata: null,
        errorMessage: action.message,
        needsCvReset: false,
        currentTimeSec: 0,
      };
    case 'METADATA_LOADED':
      if (!action.metadata.validDimensions) {
        return {
          phase: 'error',
          metadata: null,
          errorMessage:
            'No decodable video track found (0x0 dimensions). The codec may be unsupported or the file may be audio-only.',
          needsCvReset: false,
          currentTimeSec: 0,
        };
      }
      return {
        phase: 'ready',
        metadata: action.metadata,
        errorMessage: null,
        needsCvReset: true,
        currentTimeSec: 0,
      };
    case 'PLAY':
      if (state.phase === 'idle' || state.phase === 'error' || state.phase === 'loading') {
        return state;
      }
      return {
        ...state,
        phase: 'playing',
        errorMessage: null,
      };
    case 'PAUSE':
      if (state.phase !== 'playing' && state.phase !== 'seeking') {
        return state;
      }
      return {
        ...state,
        phase: 'paused',
      };
    case 'SEEK_START':
      if (!state.metadata) return state;
      return {
        ...state,
        phase: 'seeking',
        currentTimeSec: Math.max(0, action.timeSec),
        needsCvReset: true,
      };
    case 'SEEK_COMPLETE':
      if (!state.metadata) return state;
      return {
        ...state,
        phase: action.wasPlaying ? 'playing' : 'paused',
        currentTimeSec: Math.max(0, action.timeSec),
        needsCvReset: true,
      };
    case 'ENDED':
      if (!state.metadata) return state;
      return {
        ...state,
        phase: 'ended',
        currentTimeSec: state.metadata.durationSec,
      };
    case 'RESTART':
      if (!state.metadata) return state;
      return {
        ...state,
        phase: 'playing',
        currentTimeSec: 0,
        needsCvReset: true,
        errorMessage: null,
      };
    case 'CV_RESET_APPLIED':
      return {
        ...state,
        needsCvReset: false,
      };
    case 'MEDIA_ERROR':
      return {
        phase: 'error',
        metadata: null,
        errorMessage: action.message,
        needsCvReset: true,
        currentTimeSec: 0,
      };
    case 'CLEAR_FILE':
      return createInitialVideoInputState();
    default:
      return state;
  }
}

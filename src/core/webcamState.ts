export type WebcamStatus =
  | 'idle'
  | 'requesting'
  | 'active'
  | 'denied'
  | 'error';

export interface WebcamErrorInfo {
  status: 'denied' | 'error';
  title: string;
  message: string;
}

export interface StoppableTrack {
  stop: () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onended?: ((this: any, ev: any) => any) | null;
}

export interface StoppableMediaStream {
  getTracks: () => StoppableTrack[];
}

/**
 * Maps browser getUserMedia failures to friendly, actionable UI states so users
 * understand camera access is optional and can continue with uploaded videos.
 */
export function classifyCameraError(err: unknown): WebcamErrorInfo {
  const name =
    typeof err === 'object' && err !== null && 'name' in err
      ? String((err as { name?: unknown }).name ?? '')
      : '';
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : '';

  const lowerMsg = rawMessage.toLowerCase();

  if (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    name === 'SecurityError' ||
    lowerMsg.includes('permission') ||
    lowerMsg.includes('denied')
  ) {
    return {
      status: 'denied',
      title: 'Camera permission was denied',
      message:
        'Camera access is completely optional. You can continue processing uploaded videos or built-in highway samples without enabling your webcam.',
    };
  }

  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      status: 'error',
      title: 'No camera device found',
      message:
        'No webcam was detected on this device. You can continue using uploaded video files or built-in traffic samples.',
    };
  }

  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      status: 'error',
      title: 'Camera is currently in use',
      message:
        'Another application may be using your camera. Close it and try again, or continue with uploaded videos.',
    };
  }

  return {
    status: 'error',
    title: 'Unable to start webcam',
    message:
      rawMessage ||
      'Camera access is unavailable in this browser. You can continue using uploaded videos or built-in traffic samples.',
  };
}

/**
 * Stops every track on a MediaStream and detaches track ended listeners so the
 * operating system immediately releases the hardware camera.
 */
export function stopMediaStream(stream: StoppableMediaStream | null): number {
  if (!stream) return 0;
  const tracks = stream.getTracks();
  let stoppedCount = 0;
  for (const track of tracks) {
    try {
      if ('onended' in track) {
        track.onended = null;
      }
      track.stop();
      stoppedCount += 1;
    } catch {
      // Ignore individual track stop errors during teardown
    }
  }
  return stoppedCount;
}

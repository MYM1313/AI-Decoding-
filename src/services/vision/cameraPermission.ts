export type CameraPermissionState = 'granted' | 'denied' | 'prompt' | 'unsupported';

export type CameraInitErrorState =
  | 'permission-denied'
  | 'unavailable'
  | 'in-use'
  | 'unsupported';

export interface CameraErrorResolution {
  state: CameraInitErrorState;
  title: string;
  message: string;
  settingsSteps: string[];
}

export interface PermissionStatusLike {
  state?: string;
  onchange?: ((this: unknown, ev: unknown) => void) | null;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
}

export interface NavigatorPermissionLike {
  permissions?: {
    query?: (descriptor: { name: PermissionName }) => Promise<PermissionStatusLike>;
  };
  mediaDevices?: {
    getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  };
  userAgent?: string;
}

export function normalizeCameraPermissionState(raw: string | undefined): CameraPermissionState {
  if (raw === 'granted' || raw === 'denied' || raw === 'prompt') {
    return raw;
  }
  return 'unsupported';
}

/**
 * Safely queries browser camera permission status without throwing or blocking getUserMedia.
 */
export async function queryCameraPermissionStatus(
  nav: NavigatorPermissionLike | undefined = typeof navigator !== 'undefined'
    ? (navigator as unknown as NavigatorPermissionLike)
    : undefined
): Promise<{ state: CameraPermissionState; statusObj: PermissionStatusLike | null }> {
  try {
    if (!nav?.permissions || typeof nav.permissions.query !== 'function') {
      return { state: 'unsupported', statusObj: null };
    }
    const statusObj = await nav.permissions.query({ name: 'camera' as PermissionName });
    return {
      state: normalizeCameraPermissionState(statusObj?.state),
      statusObj: statusObj ?? null,
    };
  } catch {
    return { state: 'unsupported', statusObj: null };
  }
}

/**
 * Determines whether a new getUserMedia acquisition is actually needed, avoiding
 * repeated camera permission prompts once permission is already granted and a live matching stream exists.
 */
export function shouldRequestNewCameraStream(params: {
  hasLiveStreamTrack: boolean;
  permissionState: CameraPermissionState;
  permissionGrantedInSession: boolean;
  currentDeviceId: string | null;
  targetDeviceId: string | null;
  currentFacing: 'environment' | 'user';
  targetFacing: 'environment' | 'user';
  forceRestart?: boolean;
}): boolean {
  if (params.forceRestart) {
    return true;
  }
  if (!params.hasLiveStreamTrack) {
    return true;
  }
  const sameDevice =
    params.targetDeviceId === null
      ? params.currentDeviceId === null && params.currentFacing === params.targetFacing
      : params.targetDeviceId === params.currentDeviceId;
  if (
    sameDevice &&
    (params.permissionState === 'granted' || params.permissionGrantedInSession)
  ) {
    return false;
  }
  return !sameDevice;
}

/**
 * Produces accurate starting copy so browsers where camera permission was already granted
 * open directly without displaying prompt-waiting instructions.
 */
export function resolveCameraStartingCopy(
  permissionState: CameraPermissionState,
  permissionGrantedInSession: boolean
): { title: string; subtitle: string; statusDetail: string } {
  if (permissionState === 'granted' || permissionGrantedInSession) {
    return {
      title: 'Opening Camera',
      subtitle: 'Permission already granted — starting live scanner directly.',
      statusDetail: 'Opening live camera directly...',
    };
  }
  return {
    title: 'Requesting Camera Access',
    subtitle: 'Allow camera access in the browser prompt to begin scanning immediately.',
    statusDetail: 'Requesting camera permission...',
  };
}

export function isMobileUserAgent(userAgent?: string): boolean {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
}

/**
 * Classifies MediaDevices / OS camera errors into clear, actionable guidance.
 */
export function classifyCameraInitializationError(
  err: unknown,
  options?: { isSecureContext?: boolean; userAgent?: string }
): CameraErrorResolution {
  const secure =
    options?.isSecureContext ??
    (typeof window !== 'undefined' ? window.isSecureContext !== false : true);
  const mobile = isMobileUserAgent(options?.userAgent);
  const domErr = err as { name?: string; message?: string } | undefined;
  const errName = domErr?.name ?? '';
  const errMsg = domErr?.message ?? '';

  if (
    errName === 'NotAllowedError' ||
    errName === 'PermissionDeniedError' ||
    errName === 'PermissionDismissedError'
  ) {
    return {
      state: 'permission-denied',
      title: 'Camera Permission Blocked',
      message: mobile
        ? 'Camera access is blocked. Enable Camera permission for this site in your mobile browser and device settings, then tap Retry Camera.'
        : 'Camera access was denied. Enable Camera permission for this site in your browser settings, then tap Retry Camera.',
      settingsSteps: mobile
        ? [
            'Tap the lock or page-settings icon in the address bar and set Camera to Allow.',
            'If still blocked, open device Settings > Apps (or Safari/Chrome) > Camera and allow browser access.',
            'Return here and tap Retry Camera (or scan an image file below).',
          ]
        : [
            'Click the lock or site-controls icon to the left of the address bar.',
            'Find Camera, switch it from Block/Ask to Allow, and reload or tap Retry Camera.',
            'On macOS/Windows, ensure OS Privacy Settings also allow camera access for this browser.',
          ],
    };
  }

  if (errName === 'SecurityError' || !secure) {
    return {
      state: 'unsupported',
      title: 'Secure Connection Required',
      message: !secure
        ? 'Live camera access requires a secure HTTPS connection (or localhost). Open the HTTPS URL or scan an image file below.'
        : 'Browser security policy blocked live camera access in this frame. Open in a top-level HTTPS tab or upload an image file below.',
      settingsSteps: [
        'Open this scanner over HTTPS rather than plain HTTP.',
        'If embedded inside a restricted frame, open the scanner directly in its own browser tab.',
      ],
    };
  }

  if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
    return {
      state: 'unavailable',
      title: 'No Camera Found',
      message:
        'No usable camera was detected on this device or browser profile. Connect/enable a camera or upload a study image below.',
      settingsSteps: [
        'Verify your webcam or rear phone camera is connected and not disabled at the OS level.',
        'Use Scan Image File below if this device does not have an attached camera.',
      ],
    };
  }

  if (errName === 'NotReadableError' || errName === 'TrackStartError' || errName === 'AbortError') {
    return {
      state: 'in-use',
      title: 'Camera Busy or Interrupted',
      message:
        'The camera is currently in use by another app or browser tab, or failed to initialize hardware.',
      settingsSteps: [
        'Close other video calls, camera apps, or browser tabs using the camera.',
        'Tap Retry Camera once the camera is free.',
      ],
    };
  }

  if (errName === 'OverconstrainedError' || errName === 'ConstraintNotSatisfiedError') {
    return {
      state: 'unavailable',
      title: 'Camera Mode Unsupported',
      message:
        'This camera did not accept the requested lens or resolution constraints. Tap Retry Camera or upload an image file below.',
      settingsSteps: [
        'Tap Retry Camera to open using your device’s default camera lens.',
      ],
    };
  }

  return {
    state: 'unavailable',
    title: 'Camera Unavailable',
    message:
      errMsg ||
      'Unable to initialize live camera access in this browser. You can retry camera initialization or upload a practice image below.',
    settingsSteps: [
      'Check browser site permissions and confirm no other app is locking the camera.',
    ],
  };
}

export type CameraRotationDegrees = 0 | 90 | 180 | 270;

export const CAMERA_ROTATION_STORAGE_KEY = 'practice_scanner_camera_rotation_v1';

export const CAMERA_ROTATION_STEPS: readonly CameraRotationDegrees[] = [0, 90, 180, 270];

export function normalizeCameraRotation(value: unknown): CameraRotationDegrees {
  const num = Number(value);
  if (num === 90 || num === 180 || num === 270) return num;
  return 0;
}

export function isQuarterTurnRotation(deg: CameraRotationDegrees): boolean {
  return deg === 90 || deg === 270;
}

/**
 * Cycles clockwise: 0° -> 90° -> 180° -> 270° -> 0°.
 */
export function getNextCameraRotation(current: CameraRotationDegrees): CameraRotationDegrees {
  const idx = CAMERA_ROTATION_STEPS.indexOf(current);
  return CAMERA_ROTATION_STEPS[(idx + 1) % CAMERA_ROTATION_STEPS.length];
}

/**
 * Returns the effective rotation degrees to present the camera stream in horizontal landscape.
 * When the user has not picked a manual override, portrait streams (height > width) automatically
 * rotate 90° clockwise to fill the landscape preview horizontally.
 */
export function resolveEffectiveCameraRotation(params: {
  manualRotation: CameraRotationDegrees | null;
  videoWidth: number;
  videoHeight: number;
}): CameraRotationDegrees {
  if (params.manualRotation !== null) {
    return params.manualRotation;
  }
  if (params.videoWidth > 0 && params.videoHeight > 0 && params.videoHeight > params.videoWidth) {
    return 90;
  }
  return 0;
}

/**
 * Computes CSS dimensions and transform for a <video> element inside a horizontal landscape
 * container (containerW × containerH) so 90°/270° rotated streams fill cleanly without clipping.
 */
export function computeRotatedVideoLayout(params: {
  containerWidth: number;
  containerHeight: number;
  rotation: CameraRotationDegrees;
  digitalZoom: number;
}): {
  widthPx: number | null;
  heightPx: number | null;
  transform: string | undefined;
  isQuarterTurn: boolean;
} {
  const safeZoom = Number.isFinite(params.digitalZoom) && params.digitalZoom > 1.001
    ? params.digitalZoom
    : 1;
  const quarter = isQuarterTurnRotation(params.rotation);

  if (params.rotation === 0 && safeZoom === 1) {
    return {
      widthPx: null,
      heightPx: null,
      transform: undefined,
      isQuarterTurn: false,
    };
  }

  if (quarter && params.containerWidth > 0 && params.containerHeight > 0) {
    const parts = [
      'translate(-50%, -50%)',
      `rotate(${params.rotation}deg)`,
    ];
    if (safeZoom > 1) {
      parts.push(`scale(${safeZoom.toFixed(4)})`);
    }
    return {
      widthPx: Math.round(params.containerHeight),
      heightPx: Math.round(params.containerWidth),
      transform: parts.join(' '),
      isQuarterTurn: true,
    };
  }

  const parts: string[] = [];
  if (params.rotation !== 0) {
    parts.push(`rotate(${params.rotation}deg)`);
  }
  if (safeZoom > 1) {
    parts.push(`scale(${safeZoom.toFixed(4)})`);
  }
  return {
    widthPx: null,
    heightPx: null,
    transform: parts.length > 0 ? parts.join(' ') : undefined,
    isQuarterTurn: false,
  };
}

/**
 * Computes rotated output dimensions for a cropped source rectangle.
 */
export function computeRotatedCropDimensions(
  sourceWidth: number,
  sourceHeight: number,
  rotation: CameraRotationDegrees
): { width: number; height: number } {
  if (isQuarterTurnRotation(rotation)) {
    return { width: sourceHeight, height: sourceWidth };
  }
  return { width: sourceWidth, height: sourceHeight };
}

export function formatCameraRotationLabel(deg: CameraRotationDegrees): string {
  return deg === 0 ? '0°' : `${deg}°`;
}

export function loadSavedCameraRotation(
  storage?: Pick<Storage, 'getItem'> | null
): CameraRotationDegrees | null {
  const store =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (!store) return null;
  try {
    const raw = store.getItem(CAMERA_ROTATION_STORAGE_KEY);
    if (raw === null || raw === 'auto' || raw === '') return null;
    return normalizeCameraRotation(raw);
  } catch {
    return null;
  }
}

export function saveCameraRotation(
  rotation: CameraRotationDegrees | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null
): void {
  const store =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (!store) return;
  try {
    if (rotation === null) {
      store.removeItem(CAMERA_ROTATION_STORAGE_KEY);
    } else {
      store.setItem(CAMERA_ROTATION_STORAGE_KEY, String(rotation));
    }
  } catch {
    // ignore storage errors
  }
}

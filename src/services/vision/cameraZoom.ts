export const MIN_CAMERA_ZOOM = 0.5;
export const MAX_CAMERA_ZOOM = 3.0;
export const DEFAULT_CAMERA_ZOOM = 0.95;
export const CAMERA_ZOOM_STORAGE_KEY = 'practice_scanner_last_camera_zoom_v1';

export const CAMERA_ZOOM_PRESETS = [
  0.5, 0.95, 1.0, 1.1, 1.2, 1.3, 1.5, 2.0, 2.5, 3.0,
] as const;

export type CameraZoomPreset = (typeof CAMERA_ZOOM_PRESETS)[number];

export interface CameraZoomCapabilities {
  hasHardwareZoom: boolean;
  minZoom: number;
  maxZoom: number;
  zoomStep: number | null;
  supportsHalfXConstraint: boolean;
  ultraWideDeviceId: string | null;
  primaryBackDeviceId: string | null;
  mode: 'zoom-constraint' | 'multi-lens-device' | 'single-lens-fallback';
}

export type CameraZoomStrategy =
  | 'native-hardware'
  | 'hybrid-digital'
  | 'digital-fallback'
  | 'multi-lens'
  | 'widest-available';

export interface CameraZoomPlan {
  desiredZoom: number;
  targetHardwareZoom: number | null;
  digitalZoomScale: number;
  effectiveZoom: number;
  requiresLensSwitchTo: 'ultra-wide' | 'primary' | null;
  strategy: CameraZoomStrategy;
}

const ULTRA_WIDE_LABEL_RE = /(?:ultra[\s-]*wide|0\.5\s*x|wide[\s-]*angle|macro[\s-]*wide)/i;
const EXCLUDED_LENS_LABEL_RE = /(?:front|user|selfie|facetime|tele(?:photo)?|macro(?!\s*wide)|depth|ir\b|infrared|tof\b)/i;
const BACK_LABEL_RE = /(?:back|rear|environment|world|camera2\s*0|dual[\s-]*wide)/i;

export function clampCameraZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return DEFAULT_CAMERA_ZOOM;
  const clamped = Math.max(MIN_CAMERA_ZOOM, Math.min(MAX_CAMERA_ZOOM, zoom));
  return Number(clamped.toFixed(2));
}

function resolveZoomStorage(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadSavedCameraZoom(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): number {
  const store = resolveZoomStorage(storage);
  if (!store) return DEFAULT_CAMERA_ZOOM;
  try {
    const raw = store.getItem(CAMERA_ZOOM_STORAGE_KEY);
    if (raw === null || raw.trim() === '') return DEFAULT_CAMERA_ZOOM;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_CAMERA_ZOOM;
    return clampCameraZoom(parsed);
  } catch {
    return DEFAULT_CAMERA_ZOOM;
  }
}

export function saveCameraZoom(
  zoom: number,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): number {
  const safe = clampCameraZoom(zoom);
  const store = resolveZoomStorage(storage);
  if (store) {
    try {
      store.setItem(CAMERA_ZOOM_STORAGE_KEY, String(safe));
    } catch {
      // Ignore storage quota or private-browsing errors cleanly
    }
  }
  return safe;
}

export function formatZoomLabel(zoom: number): string {
  const safe = clampCameraZoom(zoom);
  if (Math.abs(safe * 10 - Math.round(safe * 10)) < 0.005) {
    return `${safe.toFixed(1)}×`;
  }
  return `${safe.toFixed(2)}×`;
}

export function isUltraWideBackLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (EXCLUDED_LENS_LABEL_RE.test(trimmed)) return false;
  return ULTRA_WIDE_LABEL_RE.test(trimmed);
}

export function findUltraWideBackDevice(
  devices: ReadonlyArray<{ deviceId: string; label?: string; kind?: string }>
): { deviceId: string; label: string } | null {
  for (const device of devices) {
    if (device.kind && device.kind !== 'videoinput') continue;
    if (!device.deviceId) continue;
    const label = device.label ?? '';
    if (isUltraWideBackLabel(label)) {
      return { deviceId: device.deviceId, label };
    }
  }
  return null;
}

export function findPrimaryBackDevice(
  devices: ReadonlyArray<{ deviceId: string; label?: string; kind?: string }>,
  ultraWideDeviceId: string | null
): { deviceId: string; label: string } | null {
  const candidates = devices.filter((d) => {
    if (d.kind && d.kind !== 'videoinput') return false;
    if (!d.deviceId || d.deviceId === ultraWideDeviceId) return false;
    const label = d.label ?? '';
    if (EXCLUDED_LENS_LABEL_RE.test(label)) return false;
    if (isUltraWideBackLabel(label)) return false;
    return true;
  });

  const explicitBack = candidates.find((d) => BACK_LABEL_RE.test(d.label ?? ''));
  if (explicitBack) {
    return { deviceId: explicitBack.deviceId, label: explicitBack.label ?? '' };
  }
  return null;
}

export function computeTargetHardwareZoom(
  desiredZoom: number | '0.5x' | '1x',
  minZoom: number,
  maxZoom: number,
  step?: number | null
): number {
  const safeMin = Number.isFinite(minZoom) && minZoom > 0 ? minZoom : 1;
  const safeMax = Number.isFinite(maxZoom) && maxZoom >= safeMin ? maxZoom : safeMin;
  const numericDesired =
    typeof desiredZoom === 'number'
      ? desiredZoom
      : desiredZoom === '0.5x'
        ? 0.5
        : 1;
  let clamped = Math.max(safeMin, Math.min(safeMax, numericDesired));
  if (typeof step === 'number' && Number.isFinite(step) && step > 0) {
    const snapped = safeMin + Math.round((clamped - safeMin) / step) * step;
    clamped = Math.max(safeMin, Math.min(safeMax, snapped));
  }
  return Number(clamped.toFixed(2));
}

export function resolveCameraZoomCapabilities(params: {
  zoomRange?: { min?: number; max?: number; step?: number } | null;
  devices: ReadonlyArray<{ deviceId: string; label?: string; kind?: string }>;
  facingMode: 'environment' | 'user';
  currentDeviceId?: string | null;
}): CameraZoomCapabilities {
  const rawMin = params.zoomRange?.min;
  const rawMax = params.zoomRange?.max;
  const rawStep = params.zoomRange?.step;
  const hasHardwareZoom =
    typeof rawMin === 'number' &&
    typeof rawMax === 'number' &&
    Number.isFinite(rawMin) &&
    Number.isFinite(rawMax) &&
    rawMax > rawMin;

  const minZoom = hasHardwareZoom ? rawMin : 1;
  const maxZoom = hasHardwareZoom ? rawMax : 1;
  const zoomStep =
    hasHardwareZoom && typeof rawStep === 'number' && Number.isFinite(rawStep) && rawStep > 0
      ? rawStep
      : null;
  const supportsHalfXConstraint = hasHardwareZoom && minZoom <= 0.75;

  const ultraWide =
    params.facingMode === 'environment' ? findUltraWideBackDevice(params.devices) : null;
  const ultraWideDeviceId = ultraWide?.deviceId ?? null;

  const detectedPrimary =
    params.facingMode === 'environment'
      ? findPrimaryBackDevice(params.devices, ultraWideDeviceId)
      : null;

  const currentNonUltraId =
    params.facingMode === 'environment' &&
    params.currentDeviceId &&
    params.currentDeviceId !== ultraWideDeviceId
      ? params.currentDeviceId
      : null;

  const primaryBackDeviceId = detectedPrimary?.deviceId ?? currentNonUltraId ?? null;

  const mode = supportsHalfXConstraint
    ? 'zoom-constraint'
    : ultraWideDeviceId
      ? 'multi-lens-device'
      : 'single-lens-fallback';

  return {
    hasHardwareZoom,
    minZoom,
    maxZoom,
    zoomStep,
    supportsHalfXConstraint,
    ultraWideDeviceId,
    primaryBackDeviceId,
    mode,
  };
}

/**
 * Resolves how a requested zoom factor (0.5x–3.0x) maps to native MediaStreamTrack zoom,
 * optional multi-lens switching for 0.5x ultra-wide, and smooth digital-zoom fallback
 * without restarting the camera stream during continuous zoom adjustments.
 */
export function resolveCameraZoomPlan(params: {
  desiredZoom: number;
  capabilities: CameraZoomCapabilities;
  facingMode: 'environment' | 'user';
  activeDeviceId?: string | null;
  hardwareZoomFailed?: boolean;
  allowMultiLensSwitch?: boolean;
}): CameraZoomPlan {
  const desiredZoom = clampCameraZoom(params.desiredZoom);
  const { capabilities, facingMode, activeDeviceId, hardwareZoomFailed = false } = params;
  const allowMultiLensSwitch = params.allowMultiLensSwitch ?? true;
  const onUltraWideLens =
    Boolean(capabilities.ultraWideDeviceId) && activeDeviceId === capabilities.ultraWideDeviceId;
  const canUseHardwareZoom = capabilities.hasHardwareZoom && !hardwareZoomFailed;

  if (desiredZoom < 1.0) {
    const wantsUltraWide = desiredZoom < 0.85;
    if (canUseHardwareZoom && capabilities.minZoom <= Math.max(0.75, desiredZoom)) {
      const targetHw = computeTargetHardwareZoom(
        desiredZoom,
        capabilities.minZoom,
        capabilities.maxZoom,
        capabilities.zoomStep
      );
      const switchBackToPrimary =
        !wantsUltraWide &&
        allowMultiLensSwitch &&
        facingMode === 'environment' &&
        capabilities.mode === 'multi-lens-device' &&
        onUltraWideLens
          ? 'primary'
          : null;
      return {
        desiredZoom,
        targetHardwareZoom: targetHw,
        digitalZoomScale: 1,
        effectiveZoom: targetHw,
        requiresLensSwitchTo: switchBackToPrimary,
        strategy: 'native-hardware',
      };
    }

    if (
      wantsUltraWide &&
      facingMode === 'environment' &&
      capabilities.mode === 'multi-lens-device' &&
      capabilities.ultraWideDeviceId
    ) {
      const hwTarget =
        canUseHardwareZoom && capabilities.minZoom <= 1
          ? computeTargetHardwareZoom(
              1,
              capabilities.minZoom,
              capabilities.maxZoom,
              capabilities.zoomStep
            )
          : null;
      return {
        desiredZoom,
        targetHardwareZoom: hwTarget,
        digitalZoomScale: 1,
        effectiveZoom: onUltraWideLens ? 0.5 : allowMultiLensSwitch ? 0.5 : 1,
        requiresLensSwitchTo:
          allowMultiLensSwitch && !onUltraWideLens ? 'ultra-wide' : null,
        strategy: 'multi-lens',
      };
    }

    const switchBackToPrimary =
      !wantsUltraWide &&
      allowMultiLensSwitch &&
      facingMode === 'environment' &&
      capabilities.mode === 'multi-lens-device' &&
      onUltraWideLens
        ? 'primary'
        : null;

    const widestHw = canUseHardwareZoom
      ? computeTargetHardwareZoom(
          desiredZoom,
          capabilities.minZoom,
          capabilities.maxZoom,
          capabilities.zoomStep
        )
      : null;

    return {
      desiredZoom,
      targetHardwareZoom: widestHw,
      digitalZoomScale: 1,
      effectiveZoom: widestHw ?? 1,
      requiresLensSwitchTo: switchBackToPrimary,
      strategy: 'widest-available',
    };
  }

  // desiredZoom >= 1.0
  const switchBackToPrimary =
    allowMultiLensSwitch &&
    facingMode === 'environment' &&
    capabilities.mode === 'multi-lens-device' &&
    onUltraWideLens
      ? 'primary'
      : null;

  if (canUseHardwareZoom && capabilities.maxZoom > 1.01) {
    const targetHw = computeTargetHardwareZoom(
      desiredZoom,
      capabilities.minZoom,
      capabilities.maxZoom,
      capabilities.zoomStep
    );
    const residualDigital =
      desiredZoom > targetHw + 0.005
        ? Number((desiredZoom / Math.max(1, targetHw)).toFixed(4))
        : 1;

    return {
      desiredZoom,
      targetHardwareZoom: targetHw,
      digitalZoomScale: residualDigital,
      effectiveZoom: desiredZoom,
      requiresLensSwitchTo: switchBackToPrimary,
      strategy: residualDigital > 1.005 ? 'hybrid-digital' : 'native-hardware',
    };
  }

  return {
    desiredZoom,
    targetHardwareZoom: canUseHardwareZoom
      ? computeTargetHardwareZoom(
          1,
          capabilities.minZoom,
          capabilities.maxZoom,
          capabilities.zoomStep
        )
      : null,
    digitalZoomScale: Number(desiredZoom.toFixed(4)),
    effectiveZoom: desiredZoom,
    requiresLensSwitchTo: switchBackToPrimary,
    strategy: 'digital-fallback',
  };
}

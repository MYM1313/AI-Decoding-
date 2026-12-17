export interface CameraFocusCapabilities {
  focusModes: string[];
  supportsPointFocus: boolean;
  supportsSingleShotFocus: boolean;
  supportsManualFocus: boolean;
  supportsContinuousFocus: boolean;
  supportsFocusDistance: boolean;
  supportsFocusLock: boolean;
  exposureModes: string[];
  supportsExposureAdjustment: boolean;
  exposureCompensationRange: { min: number; max: number; step: number } | null;
}

export interface NormalizedPoint {
  x: number;
  y: number;
}

type ExtendedCapabilities = MediaTrackCapabilities & {
  focusMode?: string[];
  focusDistance?: { min?: number; max?: number; step?: number };
  pointsOfInterest?: unknown;
  exposureMode?: string[];
  exposureCompensation?: { min?: number; max?: number; step?: number };
};

type ExtendedSettings = MediaTrackSettings & {
  focusMode?: string;
  focusDistance?: number;
  exposureMode?: string;
  exposureCompensation?: number;
};

/**
 * Inspects a MediaStreamTrack's advertised focus and exposure capabilities
 * without assuming unsupported constraints work.
 */
export function detectCameraFocusCapabilities(
  track: Pick<MediaStreamTrack, 'getCapabilities'> | null | undefined
): CameraFocusCapabilities {
  const empty: CameraFocusCapabilities = {
    focusModes: [],
    supportsPointFocus: false,
    supportsSingleShotFocus: false,
    supportsManualFocus: false,
    supportsContinuousFocus: false,
    supportsFocusDistance: false,
    supportsFocusLock: false,
    exposureModes: [],
    supportsExposureAdjustment: false,
    exposureCompensationRange: null,
  };

  if (!track || typeof track.getCapabilities !== 'function') {
    return empty;
  }

  let caps: ExtendedCapabilities | null = null;
  try {
    caps = track.getCapabilities() as ExtendedCapabilities;
  } catch {
    return empty;
  }

  if (!caps) {
    return empty;
  }

  const focusModes = Array.isArray(caps.focusMode)
    ? caps.focusMode.filter((m): m is string => typeof m === 'string')
    : [];
  const exposureModes = Array.isArray(caps.exposureMode)
    ? caps.exposureMode.filter((m): m is string => typeof m === 'string')
    : [];

  const supportsPointFocus = Boolean(caps.pointsOfInterest);
  const supportsSingleShotFocus = focusModes.includes('single-shot');
  const supportsManualFocus = focusModes.includes('manual');
  const supportsContinuousFocus = focusModes.includes('continuous');
  const supportsFocusDistance = Boolean(
    caps.focusDistance &&
      typeof caps.focusDistance.max === 'number' &&
      Number.isFinite(caps.focusDistance.max)
  );
  const supportsFocusLock = supportsManualFocus || supportsSingleShotFocus;

  let exposureCompensationRange: { min: number; max: number; step: number } | null = null;
  if (
    caps.exposureCompensation &&
    typeof caps.exposureCompensation.min === 'number' &&
    typeof caps.exposureCompensation.max === 'number' &&
    Number.isFinite(caps.exposureCompensation.min) &&
    Number.isFinite(caps.exposureCompensation.max) &&
    caps.exposureCompensation.max > caps.exposureCompensation.min
  ) {
    const rawStep = caps.exposureCompensation.step;
    const step =
      typeof rawStep === 'number' && Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 0.1;
    exposureCompensationRange = {
      min: caps.exposureCompensation.min,
      max: caps.exposureCompensation.max,
      step,
    };
  }

  const supportsExposureAdjustment = Boolean(
    exposureModes.length > 0 || exposureCompensationRange !== null
  );

  return {
    focusModes,
    supportsPointFocus,
    supportsSingleShotFocus,
    supportsManualFocus,
    supportsContinuousFocus,
    supportsFocusDistance,
    supportsFocusLock,
    exposureModes,
    supportsExposureAdjustment,
    exposureCompensationRange,
  };
}

/**
 * Maps a tap point in the HTML preview container (using CSS object-cover or object-contain)
 * into normalized [0..1] camera sensor coordinates so edge taps focus on that exact area.
 */
export function mapViewportPointToCameraPoint(params: {
  x: number;
  y: number;
  viewportWidth: number;
  viewportHeight: number;
  videoWidth: number;
  videoHeight: number;
  objectFit?: 'cover' | 'contain';
  digitalZoom?: number;
}): NormalizedPoint {
  const vw = params.viewportWidth;
  const vh = params.viewportHeight;
  if (vw <= 0 || vh <= 0) {
    return { x: 0.5, y: 0.5 };
  }

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const dZoom =
    typeof params.digitalZoom === 'number' &&
    Number.isFinite(params.digitalZoom) &&
    params.digitalZoom > 1
      ? Math.min(4, params.digitalZoom)
      : 1;
  const rawVx = clamp01(params.x / vw);
  const rawVy = clamp01(params.y / vh);
  const vx = clamp01(0.5 + (rawVx - 0.5) / dZoom);
  const vy = clamp01(0.5 + (rawVy - 0.5) / dZoom);

  const srcW = params.videoWidth;
  const srcH = params.videoHeight;
  if (srcW <= 0 || srcH <= 0 || params.objectFit === 'contain') {
    return {
      x: Number(vx.toFixed(4)),
      y: Number(vy.toFixed(4)),
    };
  }

  const srcAspect = srcW / srcH;
  const viewAspect = vw / vh;

  let visX = 0;
  let visY = 0;
  let visW = 1;
  let visH = 1;

  if (srcAspect > viewAspect) {
    visW = viewAspect / srcAspect;
    visX = (1 - visW) / 2;
  } else if (srcAspect < viewAspect) {
    visH = srcAspect / viewAspect;
    visY = (1 - visH) / 2;
  }

  return {
    x: Number(clamp01(visX + vx * visW).toFixed(4)),
    y: Number(clamp01(visY + vy * visH).toFixed(4)),
  };
}

/**
 * Computes a conservative exposure compensation (EV) adjustment from local luminance
 * and highlight clipping ratio so dark regions gain visibility without overexposing highlights.
 */
export function computeSafeExposureCompensation(params: {
  meanLuminance: number;
  highlightRatio: number;
  minEv: number;
  maxEv: number;
  step?: number;
  currentEv?: number | null;
}): number {
  const step =
    typeof params.step === 'number' && Number.isFinite(params.step) && params.step > 0
      ? params.step
      : 0.1;
  const current =
    typeof params.currentEv === 'number' && Number.isFinite(params.currentEv)
      ? params.currentEv
      : 0;

  let desiredEv = current;

  if (params.highlightRatio > 0.18 || params.meanLuminance > 218) {
    const severity = Math.max(
      (params.meanLuminance - 210) / 45,
      (params.highlightRatio - 0.16) / 0.35
    );
    const stepDown = Math.min(1.0, Math.max(0.3, severity * 0.85));
    desiredEv = Math.min(current, 0) - stepDown;
  } else if (params.meanLuminance < 110 && params.highlightRatio < 0.06) {
    const darkness = (115 - params.meanLuminance) / 115;
    const stepUp = Math.min(1.0, Math.max(0.25, darkness * 0.95));
    desiredEv = Math.max(0, current) + stepUp;
    // Cap boost well below max when highlights are near threshold
    if (params.highlightRatio > 0.03) {
      desiredEv = Math.min(desiredEv, 0.5);
    }
  } else if (params.highlightRatio > 0.10 && current > 0) {
    desiredEv = Math.max(0, current - 0.3);
  } else if (Math.abs(current) <= 0.15) {
    desiredEv = 0;
  }

  const clamped = Math.max(params.minEv, Math.min(params.maxEv, desiredEv));
  const snapped = Math.round(clamped / step) * step;
  const finalEv = Math.max(params.minEv, Math.min(params.maxEv, snapped));
  return Number(finalEv.toFixed(2));
}

export interface PointFocusResult {
  pointApplied: boolean;
  exposureApplied: boolean;
  appliedEv: number | null;
}

export interface FocusLockResult {
  locked: boolean;
  modeUsed: 'manual' | 'single-shot' | 'unsupported';
}

async function tryApplyAdvancedConstraints(
  track: MediaStreamTrack,
  adv: Record<string, unknown>
): Promise<boolean> {
  if (Object.keys(adv).length === 0) return false;
  try {
    await track.applyConstraints({
      advanced: [adv] as unknown as MediaTrackConstraintSet[],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Triggers autofocus & auto-exposure metering at the normalized camera point.
 * Gracefully strips unsupported constraints if a browser/driver rejects combined options.
 */
export async function triggerPointAutofocus(params: {
  track: MediaStreamTrack;
  capabilities: CameraFocusCapabilities;
  point: NormalizedPoint;
  targetEv?: number | null;
}): Promise<PointFocusResult> {
  const { track, capabilities, point, targetEv } = params;
  const focusAdv: Record<string, unknown> = {};

  if (capabilities.supportsPointFocus) {
    focusAdv.pointsOfInterest = [{ x: point.x, y: point.y }];
  }
  if (capabilities.supportsSingleShotFocus) {
    focusAdv.focusMode = 'single-shot';
  } else if (capabilities.supportsContinuousFocus) {
    focusAdv.focusMode = 'continuous';
  }

  let pointApplied = false;
  if (Object.keys(focusAdv).length > 0) {
    pointApplied = await tryApplyAdvancedConstraints(track, focusAdv);
    // If combined pointsOfInterest + focusMode failed, retry individually
    if (!pointApplied && capabilities.supportsPointFocus && focusAdv.focusMode) {
      const poiOnly = await tryApplyAdvancedConstraints(track, {
        pointsOfInterest: [{ x: point.x, y: point.y }],
      });
      const modeOnly = await tryApplyAdvancedConstraints(track, {
        focusMode: focusAdv.focusMode,
      });
      pointApplied = poiOnly || modeOnly;
    }
  }

  let exposureApplied = false;
  let appliedEv: number | null = null;
  if (capabilities.supportsExposureAdjustment) {
    const expAdv: Record<string, unknown> = {};
    if (capabilities.exposureModes.includes('single-shot')) {
      expAdv.exposureMode = 'single-shot';
    } else if (capabilities.exposureModes.includes('continuous')) {
      expAdv.exposureMode = 'continuous';
    }
    if (
      typeof targetEv === 'number' &&
      Number.isFinite(targetEv) &&
      capabilities.exposureCompensationRange
    ) {
      expAdv.exposureCompensation = targetEv;
    }

    if (Object.keys(expAdv).length > 0) {
      exposureApplied = await tryApplyAdvancedConstraints(track, expAdv);
      if (exposureApplied && typeof expAdv.exposureCompensation === 'number') {
        appliedEv = expAdv.exposureCompensation;
      } else if (!exposureApplied && typeof expAdv.exposureCompensation === 'number') {
        const evOnly = await tryApplyAdvancedConstraints(track, {
          exposureCompensation: expAdv.exposureCompensation,
        });
        if (evOnly) {
          exposureApplied = true;
          appliedEv = expAdv.exposureCompensation;
        }
      }
    }
  }

  return { pointApplied, exposureApplied, appliedEv };
}

/**
 * Locks focus at the current achieved focus point only when hardware genuinely supports
 * 'manual' or 'single-shot' focus mode and confirms it did not stay in 'continuous'.
 */
export async function lockCameraFocus(params: {
  track: MediaStreamTrack;
  capabilities: CameraFocusCapabilities;
}): Promise<FocusLockResult> {
  const { track, capabilities } = params;

  if (!capabilities.supportsFocusLock) {
    return { locked: false, modeUsed: 'unsupported' };
  }

  const currentSettings = (track.getSettings?.() ?? {}) as ExtendedSettings;

  if (capabilities.supportsManualFocus) {
    const adv: Record<string, unknown> = { focusMode: 'manual' };
    if (
      typeof currentSettings.focusDistance === 'number' &&
      Number.isFinite(currentSettings.focusDistance)
    ) {
      adv.focusDistance = currentSettings.focusDistance;
    }

    let ok = await tryApplyAdvancedConstraints(track, adv);
    if (!ok && 'focusDistance' in adv) {
      ok = await tryApplyAdvancedConstraints(track, { focusMode: 'manual' });
    }

    if (ok) {
      const after = (track.getSettings?.() ?? {}) as ExtendedSettings;
      if (!after.focusMode || after.focusMode === 'manual') {
        return { locked: true, modeUsed: 'manual' };
      }
    }
  }

  if (capabilities.supportsSingleShotFocus) {
    const ok = await tryApplyAdvancedConstraints(track, { focusMode: 'single-shot' });
    if (ok) {
      const after = (track.getSettings?.() ?? {}) as ExtendedSettings;
      if (!after.focusMode || after.focusMode === 'single-shot') {
        return { locked: true, modeUsed: 'single-shot' };
      }
    }
  }

  return { locked: false, modeUsed: 'unsupported' };
}

/**
 * Unlocks camera focus and returns to continuous autofocus/auto-exposure where supported.
 */
export async function unlockCameraFocus(params: {
  track: MediaStreamTrack;
  capabilities: CameraFocusCapabilities;
}): Promise<void> {
  const { track, capabilities } = params;
  const adv: Record<string, unknown> = {};

  if (capabilities.supportsContinuousFocus) {
    adv.focusMode = 'continuous';
  }
  if (capabilities.exposureModes.includes('continuous')) {
    adv.exposureMode = 'continuous';
  }
  if (capabilities.exposureCompensationRange) {
    const { min, max } = capabilities.exposureCompensationRange;
    if (0 >= min && 0 <= max) {
      adv.exposureCompensation = 0;
    }
  }

  if (Object.keys(adv).length > 0) {
    const ok = await tryApplyAdvancedConstraints(track, adv);
    if (!ok && adv.focusMode) {
      await tryApplyAdvancedConstraints(track, { focusMode: adv.focusMode });
    }
  }
}

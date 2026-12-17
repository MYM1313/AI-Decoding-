import type { ParsedMcqQuestion } from '../../types/study';
import type { FrameVisibilityStatus } from './scanGeometry';
import type { FrameThumbSignature } from './sceneChangeDetector';

export type FrameQualityIssue =
  | 'blur'
  | 'low-contrast'
  | 'low-resolution'
  | 'dark'
  | 'glare'
  | 'poor-visibility';

export interface TextCoverageStats {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  areaRatio: number;
  touchesEdge: boolean;
  activeBlockRatio: number;
}

export interface FrameQualityAssessment {
  qualityScore: number; // 0..100
  sharpness: number;
  contrast: number;
  meanLuminance: number;
  resolutionScore: number;
  issues: FrameQualityIssue[];
  textFocusPoint: { x: number; y: number };
  textCoverage: TextCoverageStats;
}

export type OptimizerAction =
  | { type: 'none' }
  | {
      type: 'focus';
      focusPoint: { x: number; y: number };
      reason: 'blur-detected' | 'clarity-dropped' | 'new-page';
    }
  | {
      type: 'zoom';
      targetZoom: number;
      direction: 'in' | 'out' | 'reset' | 'revert';
      reason: string;
    }
  | {
      type: 'verify-ocr';
      reason: 'post-adjustment' | 'unclear-text';
    };

export interface OptimizerTickInput {
  nowMs: number;
  quality: FrameQualityAssessment;
  currentZoom: number;
  minAutoZoom: number;
  maxAutoZoom: number;
  isBlankFrame: boolean;
  isMotionUnstable: boolean;
  isAnalyzing: boolean;
  focusLockedByUser: boolean;
}

/**
 * Assesses overall image quality (0-100%), detects blur/contrast/resolution/exposure
 * issues, and locates the document's active text region centroid from the 96x72
 * thumbnail signature without extra canvas allocations.
 */
export function assessFrameQualityFromSignature(
  signature: FrameThumbSignature,
  videoWidth: number,
  videoHeight: number,
  digitalZoom = 1
): FrameQualityAssessment {
  const issues: FrameQualityIssue[] = [];
  const sharpness = signature.sharpness ?? 0;
  const contrast = signature.stdDev ?? 0;
  const meanLuminance = signature.mean ?? 0;

  // Effective source pixel height visible after CSS digital zoom crop
  const safeDigitalZoom = Number.isFinite(digitalZoom) && digitalZoom > 1 ? digitalZoom : 1;
  const effectiveShortSide =
    videoWidth > 0 && videoHeight > 0
      ? Math.min(videoWidth, videoHeight) / safeDigitalZoom
      : 480;

  // Resolution score: 720p+ unzoomed ~100, 360p ~60, <240p drops sharply
  const resolutionScore = Math.max(
    10,
    Math.min(100, Math.round(((effectiveShortSide - 140) / 580) * 100))
  );
  if (effectiveShortSide < 340) {
    issues.push('low-resolution');
  }

  if (signature.isBlank) {
    if (meanLuminance < 40) issues.push('dark');
    else if (meanLuminance > 248) issues.push('glare');
    else issues.push('poor-visibility');
  } else {
    if (signature.isBlurry || sharpness < 14.0) {
      issues.push('blur');
    }
    if (contrast < 16) {
      issues.push('low-contrast');
    }
    if (meanLuminance < 52) {
      issues.push('dark');
    } else if (meanLuminance > 242) {
      issues.push('glare');
    }
  }

  // Locate document text region via 6x6 block edge-energy grid
  const w = signature.width ?? 0;
  const h = signature.height ?? 0;
  let focusX = 0.5;
  let focusY = 0.5;
  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;
  let activeBlocks = 0;
  const totalBlocks = 36;

  if (w >= 24 && h >= 24 && signature.pixels.length >= w * h) {
    const cols = 6;
    const rows = 6;
    const blockW = w / cols;
    const blockH = h / rows;
    const blockEnergies = new Float64Array(totalBlocks);
    let maxEnergy = 0;

    for (let by = 0; by < rows; by++) {
      const yStart = Math.max(1, Math.floor(by * blockH));
      const yEnd = Math.min(h - 1, Math.floor((by + 1) * blockH));
      for (let bx = 0; bx < cols; bx++) {
        const xStart = Math.max(1, Math.floor(bx * blockW));
        const xEnd = Math.min(w - 1, Math.floor((bx + 1) * blockW));
        let energySum = 0;
        let samples = 0;
        for (let y = yStart; y < yEnd; y++) {
          const rowOffset = y * w;
          for (let x = xStart; x < xEnd; x++) {
            const idx = rowOffset + x;
            const lap = Math.abs(
              4 * signature.pixels[idx] -
                signature.pixels[idx - 1] -
                signature.pixels[idx + 1] -
                signature.pixels[idx - w] -
                signature.pixels[idx + w]
            );
            if (lap >= 10) {
              energySum += lap;
            }
            samples++;
          }
        }
        const avgEnergy = samples > 0 ? energySum / samples : 0;
        const bIdx = by * cols + bx;
        blockEnergies[bIdx] = avgEnergy;
        if (avgEnergy > maxEnergy) maxEnergy = avgEnergy;
      }
    }

    const activeThreshold = Math.max(2.2, maxEnergy * 0.28);
    let weightSum = 0;
    let wxSum = 0;
    let wySum = 0;

    for (let by = 0; by < rows; by++) {
      for (let bx = 0; bx < cols; bx++) {
        const energy = blockEnergies[by * cols + bx];
        if (energy >= activeThreshold) {
          activeBlocks += 1;
          const cx = (bx + 0.5) / cols;
          const cy = (by + 0.5) / rows;
          wxSum += cx * energy;
          wySum += cy * energy;
          weightSum += energy;
          if (bx / cols < minX) minX = bx / cols;
          if ((bx + 1) / cols > maxX) maxX = (bx + 1) / cols;
          if (by / rows < minY) minY = by / rows;
          if ((by + 1) / rows > maxY) maxY = (by + 1) / rows;
        }
      }
    }

    if (weightSum > 0) {
      focusX = Math.max(0.12, Math.min(0.88, Number((wxSum / weightSum).toFixed(3))));
      focusY = Math.max(0.12, Math.min(0.88, Number((wySum / weightSum).toFixed(3))));
    }
  }

  if (activeBlocks === 0) {
    minX = 0.25;
    maxX = 0.75;
    minY = 0.25;
    maxY = 0.75;
  }

  const areaRatio = Math.max(0, Math.min(1, (maxX - minX) * (maxY - minY)));
  const activeBlockRatio = activeBlocks / totalBlocks;
  const touchesEdge =
    activeBlocks >= 4 && (minX <= 0.01 || maxX >= 0.99 || minY <= 0.01 || maxY >= 0.99);

  // Compute balanced Image Quality (%) score (0..99 typical, 100 only if truly pristine)
  let qualityScore: number;
  if (signature.isBlank) {
    qualityScore = Math.max(0, Math.min(18, Math.round(contrast * 2.5)));
  } else {
    const sharpnessScore = Math.min(100, (sharpness / 32) * 100);
    const contrastScore = Math.min(100, (contrast / 42) * 100);
    // Ideal text-document brightness sits around 110..220
    const exposurePenalty =
      meanLuminance < 65
        ? Math.min(45, (65 - meanLuminance) * 0.9)
        : meanLuminance > 232
          ? Math.min(45, (meanLuminance - 232) * 1.8)
          : 0;
    const rawQuality =
      sharpnessScore * 0.56 +
      contrastScore * 0.26 +
      resolutionScore * 0.18 -
      exposurePenalty;

    const clamped = Math.max(5, Math.min(100, Math.round(rawQuality)));
    // Only allow 100% if sharpness, contrast, resolution, and lighting are all genuinely top-tier
    qualityScore =
      clamped >= 100 && (sharpness < 36 || contrast < 44 || resolutionScore < 95 || exposurePenalty > 0)
        ? 99
        : clamped;
  }

  return {
    qualityScore,
    sharpness: Number(sharpness.toFixed(2)),
    contrast: Number(contrast.toFixed(2)),
    meanLuminance: Number(meanLuminance.toFixed(1)),
    resolutionScore,
    issues,
    textFocusPoint: { x: focusX, y: focusY },
    textCoverage: {
      minX,
      maxX,
      minY,
      maxY,
      areaRatio: Number(areaRatio.toFixed(3)),
      touchesEdge,
      activeBlockRatio: Number(activeBlockRatio.toFixed(3)),
    },
  };
}

/**
 * Computes an honest OCR Confidence (%) indicator.
 * Strictly avoids reporting 100% unless recognition, parse completeness, and frame
 * sharpness genuinely support near-total certainty.
 */
export function computeHonestOcrConfidencePercent(params: {
  rawConfidence: number;
  parsed: ParsedMcqQuestion | null;
  imageQualityPercent: number;
  visibilityStatus?: FrameVisibilityStatus;
}): number {
  const { rawConfidence, parsed, imageQualityPercent, visibilityStatus } = params;
  if (!Number.isFinite(rawConfidence) || rawConfidence <= 0) {
    return 0;
  }

  let pct = Math.round(Math.max(0, Math.min(1, rawConfidence)) * 100);

  if (visibilityStatus === 'blank' || visibilityStatus === 'dark' || visibilityStatus === 'glare') {
    return 0;
  }
  if (visibilityStatus === 'fog-or-severe-blur') {
    pct = Math.min(pct, 42);
  } else if (visibilityStatus === 'slight-blur') {
    pct = Math.min(pct, 84);
  }

  if (!parsed || !parsed.question.trim()) {
    pct = Math.min(pct, 35);
  } else {
    if (!parsed.isValidPracticeQuestion) {
      pct = Math.min(pct, 58);
    }
    if (parsed.isIncomplete) {
      pct = Math.min(pct, 74);
    }
    if (parsed.isUncertain) {
      pct = Math.min(pct, 86);
    }
  }

  if (imageQualityPercent < 45) {
    pct = Math.min(pct, Math.max(25, imageQualityPercent + 18));
  }

  const genuinelyPerfect =
    rawConfidence >= 0.999 &&
    Boolean(parsed?.isValidPracticeQuestion) &&
    !parsed?.isUncertain &&
    !parsed?.isIncomplete &&
    imageQualityPercent >= 90 &&
    visibilityStatus === 'clear';

  if (!genuinelyPerfect && pct >= 100) {
    pct = 99;
  }

  return Math.max(0, Math.min(100, pct));
}

const FOCUS_COOLDOWN_MS = 2500;

/**
 * Stateful coordinator for non-blocking passive autofocus on blurry text areas.
 * Automatic zooming is intentionally disabled so manual zoom remains under full user control
 * and continuous question scanning is never interrupted.
 */
export class AutoCameraOptimizer {
  private lastFocusAt = -FOCUS_COOLDOWN_MS;
  private baselineSharpness = 0;

  get isVerifyingAdjustment(): boolean {
    return false;
  }

  get hasManualOverride(): boolean {
    return false;
  }

  resetAll(): void {
    this.lastFocusAt = -FOCUS_COOLDOWN_MS;
    this.baselineSharpness = 0;
  }

  onManualZoomChanged(): void {
    // Manual zoom operates independently without auto-zoom overrides
  }

  onNewPageDetected(
    _nowMs: number,
    _currentZoom: number
  ): { resetZoomTo: number | null } {
    this.baselineSharpness = 0;
    return { resetZoomTo: null };
  }

  markOcrResult(_ocrConfidencePercent: number, _parsed: ParsedMcqQuestion | null, _nowMs: number): void {
    // Live OCR confidence is displayed via computeHonestOcrConfidencePercent without zoom loops
  }

  evaluateTick(input: OptimizerTickInput): OptimizerAction {
    const {
      nowMs,
      quality,
      isBlankFrame,
      isMotionUnstable,
      focusLockedByUser,
    } = input;

    if (isBlankFrame || isMotionUnstable) {
      return { type: 'none' };
    }

    if (this.baselineSharpness <= 0 && quality.sharpness > 0) {
      this.baselineSharpness = quality.sharpness;
    }

    const clarityDropped =
      this.baselineSharpness >= 14 &&
      quality.sharpness < this.baselineSharpness * 0.72;
    const isBlurryOrUnclear = quality.issues.includes('blur') || quality.qualityScore < 58;

    if (
      !focusLockedByUser &&
      (isBlurryOrUnclear || clarityDropped) &&
      nowMs - this.lastFocusAt >= FOCUS_COOLDOWN_MS
    ) {
      this.lastFocusAt = nowMs;
      this.baselineSharpness = quality.sharpness;
      return {
        type: 'focus',
        focusPoint: quality.textFocusPoint,
        reason: clarityDropped ? 'clarity-dropped' : 'blur-detected',
      };
    }

    if (quality.sharpness > this.baselineSharpness) {
      this.baselineSharpness = quality.sharpness;
    }

    return { type: 'none' };
  }
}


import {
  buildDarkInkZonesFromGrayscale,
  computeDarkInkZoneDelta,
  type DarkInkZoneSignature,
} from './darkInkZoneDetector';

export interface FrameThumbSignature {
  pixels: Uint8Array;
  width?: number;
  height?: number;
  mean: number;
  stdDev: number;
  sharpness?: number;
  isBlurry?: boolean;
  isBlank: boolean;
  /** Optional 4x crisp Dark-Ink multi-zone signature (Header Question-# + Middle Text + Row Widths). */
  darkInkZones?: DarkInkZoneSignature | null;
}

export type SceneDetectorState =
  | 'waiting-initial'
  | 'locked'
  | 'changing';

export interface SceneEvaluationResult {
  action: 'hold' | 'wait-motion' | 'auto-pick' | 'skip-blank';
  state: SceneDetectorState;
  reason:
    | 'analyzing'
    | 'blank-frame'
    | 'settling-initial'
    | 'initial-frame-ready'
    | 'same-question'
    | 'scene-changing'
    | 'stabilizing'
    | 'question-changed'
    | 'returned-to-same-scene';
  sceneDelta: number;
  motionDelta: number;
}

export interface SceneDetectorConfig {
  /** Minimum structural delta from last captured question to treat as a new question (default 0.06). */
  changeThreshold?: number;
  /** Maximum consecutive-frame delta considered "held steady" on handheld/screen feeds (default 0.075). */
  motionThreshold?: number;
  /** Consecutive steady samples required before auto-picking (default 2). */
  requiredStableSamples?: number;
  /** Max changing frames before settling fallback picks a changed scene (default 6). */
  maxChangingSamples?: number;
}

/**
 * Computes luminance stats, Laplacian sharpness, and blank/blur detection from a grayscale pixel buffer.
 */
export function buildSignatureFromGrayscale(
  pixels: Uint8Array,
  width?: number,
  height?: number
): FrameThumbSignature {
  const len = pixels.length;
  if (len === 0) {
    return { pixels, width, height, mean: 0, stdDev: 0, sharpness: 0, isBlurry: false, isBlank: true };
  }

  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += pixels[i];
  }
  const mean = sum / len;

  let sqDiffSum = 0;
  for (let i = 0; i < len; i++) {
    const d = pixels[i] - mean;
    sqDiffSum += d * d;
  }
  const stdDev = Math.sqrt(sqDiffSum / len);
  const isBlank = stdDev < 2.2 || mean < 6 || (mean > 253.5 && stdDev < 3);

  let sharpness = 0;
  let isBlurry = false;
  const w = width ?? 0;
  const h = height ?? 0;
  if (w >= 16 && h >= 16 && w * h <= len) {
    let lapSum = 0;
    let lapCount = 0;
    let activeLapSum = 0;
    let activeLapCount = 0;

    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        const lap = Math.abs(
          4 * pixels[idx] -
            pixels[idx - 1] -
            pixels[idx + 1] -
            pixels[idx - w] -
            pixels[idx + w]
        );
        lapSum += lap;
        lapCount++;
        if (lap >= 12) {
          activeLapSum += lap;
          activeLapCount++;
        }
      }
    }
    const avgLap = lapSum / Math.max(1, lapCount);
    const activeLapAvg = activeLapCount >= 6 ? activeLapSum / activeLapCount : 0;
    sharpness = Math.max(avgLap, activeLapAvg * 0.25);
    isBlurry = !isBlank && stdDev >= 6.0 && sharpness < 14.0;
  }

  const darkInkZones =
    !isBlank && w >= 192 && h >= 144
      ? buildDarkInkZonesFromGrayscale(pixels, w, h)
      : null;

  return { pixels, width, height, mean, stdDev, sharpness, isBlurry, isBlank, darkInkZones };
}

function computeShiftTolerantBlockDelta(a: FrameThumbSignature, b: FrameThumbSignature): number {
  const w = a.width && b.width && a.width === b.width ? a.width : 0;
  const h = a.height && b.height && a.height === b.height ? a.height : 0;
  const len = Math.min(a.pixels.length, b.pixels.length);

  if (w >= 24 && h >= 24 && w * h <= len) {
    const blockSize = 8;
    const cols = Math.floor(w / blockSize);
    const rows = Math.floor(h / blockSize);
    const blockScores: number[] = [];

    for (let by = 0; by < rows; by++) {
      for (let bx = 0; bx < cols; bx++) {
        let shiftedPixels = 0;
        let tested = 0;

        for (let dy = 0; dy < blockSize; dy++) {
          const y = by * blockSize + dy;
          if (y <= 0 || y >= h - 1) continue;
          for (let dx = 0; dx < blockSize; dx++) {
            const x = bx * blockSize + dx;
            if (x <= 0 || x >= w - 1) continue;

            const idx = y * w + x;
            const normA = a.pixels[idx] - a.mean;
            const normB = b.pixels[idx] - b.mean;

            // Check closest match within a +-1px neighborhood in both directions
            // so mild handheld tremor does not count as new text.
            let minDiffAB = 255;
            let minDiffBA = 255;
            for (let ny = -1; ny <= 1; ny++) {
              const rowOffset = (y + ny) * w;
              for (let nx = -1; nx <= 1; nx++) {
                const nIdx = rowOffset + (x + nx);
                const dAB = Math.abs(normA - (b.pixels[nIdx] - b.mean));
                if (dAB < minDiffAB) minDiffAB = dAB;
                const dBA = Math.abs(normB - (a.pixels[nIdx] - a.mean));
                if (dBA < minDiffBA) minDiffBA = dBA;
              }
            }

            tested++;
            if (Math.max(minDiffAB, minDiffBA) > 16) {
              shiftedPixels++;
            }
          }
        }

        if (tested > 0) {
          blockScores.push(shiftedPixels / tested);
        }
      }
    }

    if (blockScores.length === 0) return 0;
    blockScores.sort((x, y) => y - x);
    const topCount = Math.max(2, Math.ceil(blockScores.length * 0.14));
    let topSum = 0;
    for (let i = 0; i < topCount; i++) {
      topSum += blockScores[i];
    }
    const broadTopMean = topSum / topCount;

    // Localized text-band peak: detects single-line on-screen question/option swaps
    // on large mostly-static pages while +-1px neighborhood check still zeroes handheld tremor.
    const peakCount = Math.max(2, Math.min(4, Math.ceil(blockScores.length * 0.045)));
    let peakSum = 0;
    for (let i = 0; i < peakCount; i++) {
      peakSum += blockScores[i];
    }
    const localizedPeakMean = peakSum / peakCount;

    return Math.min(1, Math.max(broadTopMean, localizedPeakMean * 0.72));
  }

  // 1D fallback for non-grid unit signatures
  if (len >= 64) {
    const segments = 16;
    const segSize = Math.floor(len / segments);
    const segDeltas: number[] = [];
    for (let s = 0; s < segments; s++) {
      let sumA = 0;
      let sumB = 0;
      const start = s * segSize;
      for (let i = 0; i < segSize; i++) {
        sumA += a.pixels[start + i];
        sumB += b.pixels[start + i];
      }
      segDeltas.push(Math.abs((sumA / segSize - a.mean) - (sumB / segSize - b.mean)) / 130);
    }
    segDeltas.sort((x, y) => y - x);
    const topCount = Math.max(2, Math.ceil(segDeltas.length * 0.15));
    let topSum = 0;
    for (let i = 0; i < topCount; i++) topSum += segDeltas[i];
    return Math.min(1, topSum / topCount);
  }

  return 0;
}

/**
 * Computes brightness-invariant structural change between two thumbnails.
 * Uses shift-tolerant 3x3-neighborhood block matching on 2D frames so changing
 * questions at the exact same screen coordinates register strongly while
 * handheld tremor and brightness flicker are ignored.
 */
export function computeSceneDelta(a: FrameThumbSignature, b: FrameThumbSignature): number {
  const len = Math.min(a.pixels.length, b.pixels.length);
  if (len === 0) return 1;

  const has2DGrid = Boolean(a.width && b.width && a.width === b.width && a.height && b.height && a.height === b.height);
  const blockDelta = computeShiftTolerantBlockDelta(a, b);

  if (has2DGrid) {
    return blockDelta;
  }

  let zeroMeanDiffSum = 0;
  let significantShifts = 0;

  for (let i = 0; i < len; i++) {
    const normA = a.pixels[i] - a.mean;
    const normB = b.pixels[i] - b.mean;
    const diff = Math.abs(normA - normB);
    zeroMeanDiffSum += diff;
    if (diff > 12) {
      significantShifts++;
    }
  }

  const zeroMeanMad = zeroMeanDiffSum / (len * 255);
  const significantRatio = significantShifts / len;

  return Math.min(1, Math.max(zeroMeanMad, significantRatio * 0.9, blockDelta));
}

/**
 * Exact-coordinate (zero shift tolerance) localized 4x4 block delta using
 * contrast- and exposure-normalized z-scores. Used exclusively once the camera
 * feed is verified stationary for consecutive frames so small on-screen text swaps
 * trigger without requiring hand waves, while brightness/focus breathing stays near zero.
 */
export function computeStationaryTextDelta(
  a: FrameThumbSignature,
  b: FrameThumbSignature
): number {
  const w = a.width && b.width && a.width === b.width ? a.width : 0;
  const h = a.height && b.height && a.height === b.height ? a.height : 0;
  const len = Math.min(a.pixels.length, b.pixels.length);

  if (w >= 24 && h >= 24 && w * h <= len) {
    const stdA = Math.max(12, a.stdDev);
    const stdB = Math.max(12, b.stdDev);
    const blockSize = 4;
    const cols = Math.floor(w / blockSize);
    const rows = Math.floor(h / blockSize);
    const blockScores: number[] = [];

    for (let by = 0; by < rows; by++) {
      for (let bx = 0; bx < cols; bx++) {
        let changed = 0;
        let tested = 0;

        for (let dy = 0; dy < blockSize; dy++) {
          const y = by * blockSize + dy;
          const rowOffset = y * w;
          for (let dx = 0; dx < blockSize; dx++) {
            const x = bx * blockSize + dx;
            const idx = rowOffset + x;
            const rawZeroDiff = Math.abs((a.pixels[idx] - a.mean) - (b.pixels[idx] - b.mean));
            if (rawZeroDiff > 10) {
              const zA = (a.pixels[idx] - a.mean) / stdA;
              const zB = (b.pixels[idx] - b.mean) / stdB;
              if (Math.abs(zA - zB) > 0.65) {
                changed++;
              }
            }
            tested++;
          }
        }

        if (tested > 0) {
          blockScores.push(changed / tested);
        }
      }
    }

    if (blockScores.length === 0) return 0;
    blockScores.sort((x, y) => y - x);
    const topCount = Math.max(6, Math.min(20, Math.ceil(blockScores.length * 0.04)));
    let topSum = 0;
    for (let i = 0; i < topCount; i++) {
      topSum += blockScores[i];
    }
    return Math.min(1, topSum / topCount);
  }

  return 0;
}

/**
 * Pure state machine for hands-free continuous camera scanning:
 * 1. Waits for initial frame stability, then auto-picks once.
 * 2. Stays locked on the same question (ignoring hand micro-jitter).
 * 3. Detects when the user moves or switches to a new question, waits briefly for motion
 *    to settle, and automatically triggers the next pick with zero manual clicks.
 */
export class SceneChangeDetector {
  private state: SceneDetectorState = 'waiting-initial';
  private capturedSignature: FrameThumbSignature | null = null;
  private previousSignature: FrameThumbSignature | null = null;
  private stableSamples = 0;
  private changingSamples = 0;
  private stationarySteadySamples = 0;
  private stationaryChangedSamples = 0;
  private changeThreshold: number;
  private readonly motionThreshold: number;
  private readonly requiredStableSamples: number;
  private readonly maxChangingSamples: number;

  constructor(config: SceneDetectorConfig = {}) {
    this.changeThreshold = config.changeThreshold ?? 0.065;
    this.motionThreshold = config.motionThreshold ?? 0.08;
    this.requiredStableSamples = config.requiredStableSamples ?? 2;
    this.maxChangingSamples = config.maxChangingSamples ?? 6;
  }

  setChangeThreshold(threshold: number): void {
    this.changeThreshold = Math.max(0.02, Math.min(0.35, threshold));
  }

  get currentState(): SceneDetectorState {
    return this.state;
  }

  reset(): void {
    this.state = 'waiting-initial';
    this.capturedSignature = null;
    this.previousSignature = null;
    this.stableSamples = 0;
    this.changingSamples = 0;
    this.stationarySteadySamples = 0;
    this.stationaryChangedSamples = 0;
  }

  markCaptured(signature: FrameThumbSignature): void {
    this.capturedSignature = signature;
    this.previousSignature = signature;
    this.state = 'locked';
    this.stableSamples = 0;
    this.changingSamples = 0;
    this.stationarySteadySamples = 0;
    this.stationaryChangedSamples = 0;
  }

  evaluateFrame(
    current: FrameThumbSignature,
    isAnalyzing: boolean
  ): SceneEvaluationResult {
    if (isAnalyzing) {
      this.previousSignature = current;
      return {
        action: 'hold',
        state: this.state,
        reason: 'analyzing',
        sceneDelta: 0,
        motionDelta: 0,
      };
    }

    if (current.isBlank) {
      this.previousSignature = current;
      this.stableSamples = 0;
      this.changingSamples = 0;
      return {
        action: 'skip-blank',
        state: this.state,
        reason: 'blank-frame',
        sceneDelta: 0,
        motionDelta: 0,
      };
    }

    const motionDelta = this.previousSignature
      ? computeSceneDelta(this.previousSignature, current)
      : 1;
    const sceneDelta = this.capturedSignature
      ? computeSceneDelta(this.capturedSignature, current)
      : 1;
    const stationaryDelta = this.capturedSignature
      ? computeStationaryTextDelta(this.capturedSignature, current)
      : 0;
    const darkInk = this.capturedSignature
      ? computeDarkInkZoneDelta(this.capturedSignature.darkInkZones, current.darkInkZones)
      : { zoneDelta: 0, headerDelta: 0, middleCellDelta: 0, rowWidthDelta: 0 };
    const motionDarkInk = this.previousSignature
      ? computeDarkInkZoneDelta(this.previousSignature.darkInkZones, current.darkInkZones)
      : { zoneDelta: 0, headerDelta: 0, middleCellDelta: 0, rowWidthDelta: 0 };

    if (motionDelta < 0.025 && motionDarkInk.zoneDelta < 0.06) {
      this.stationarySteadySamples += 1;
    } else {
      this.stationarySteadySamples = 0;
      this.stationaryChangedSamples = 0;
    }

    this.previousSignature = current;

    if (this.state === 'waiting-initial' || !this.capturedSignature) {
      this.changingSamples += 1;
      if (motionDelta < this.motionThreshold) {
        this.stableSamples += 1;
      } else {
        this.stableSamples = 0;
      }

      if (
        this.stableSamples >= this.requiredStableSamples ||
        this.changingSamples >= this.maxChangingSamples + 2
      ) {
        this.markCaptured(current);
        return {
          action: 'auto-pick',
          state: this.state,
          reason: 'initial-frame-ready',
          sceneDelta: 1,
          motionDelta,
        };
      }

      return {
        action: 'wait-motion',
        state: this.state,
        reason: 'settling-initial',
        sceneDelta: 1,
        motionDelta,
      };
    }

    const stationaryChangeConfirmed =
      this.stationarySteadySamples >= 2 && stationaryDelta >= 0.16 && motionDelta < 0.015;
    const darkInkChangeConfirmed =
      this.stationarySteadySamples >= 2 &&
      darkInk.zoneDelta >= 0.11 &&
      motionDelta < 0.025 &&
      motionDarkInk.zoneDelta < 0.06;

    if (this.state === 'locked') {
      if (stationaryChangeConfirmed || darkInkChangeConfirmed) {
        this.stationaryChangedSamples += 1;
        if (this.stationaryChangedSamples >= 2) {
          this.markCaptured(current);
          return {
            action: 'auto-pick',
            state: this.state,
            reason: 'question-changed',
            sceneDelta: Math.max(sceneDelta, stationaryDelta * 0.45, darkInk.zoneDelta * 0.6),
            motionDelta,
          };
        }
      } else {
        this.stationaryChangedSamples = 0;
      }

      if (sceneDelta >= this.changeThreshold || darkInk.zoneDelta >= 0.24) {
        this.state = 'changing';
        this.stableSamples = 0;
        this.changingSamples = 1;
        return {
          action: 'wait-motion',
          state: this.state,
          reason: 'scene-changing',
          sceneDelta: Math.max(sceneDelta, darkInk.zoneDelta * 0.6),
          motionDelta,
        };
      }

      return {
        action: 'hold',
        state: this.state,
        reason: 'same-question',
        sceneDelta,
        motionDelta,
      };
    }

    // state === 'changing'
    this.changingSamples += 1;
    if (motionDelta < this.motionThreshold && motionDarkInk.zoneDelta < 0.08) {
      this.stableSamples += 1;
    } else {
      this.stableSamples = 0;
    }

    const settledByTimeout =
      this.changingSamples >= this.maxChangingSamples &&
      (sceneDelta >= this.changeThreshold || stationaryChangeConfirmed || darkInk.zoneDelta >= 0.11);

    if (this.stableSamples < this.requiredStableSamples && !settledByTimeout) {
      return {
        action: 'wait-motion',
        state: this.state,
        reason: 'stabilizing',
        sceneDelta: Math.max(sceneDelta, darkInk.zoneDelta * 0.6),
        motionDelta,
      };
    }

    // Motion has settled — confirm the scene or dark-ink text profile actually changed from previous question
    if (
      sceneDelta >= this.changeThreshold * 0.85 ||
      stationaryChangeConfirmed ||
      darkInk.zoneDelta >= 0.105
    ) {
      this.markCaptured(current);
      return {
        action: 'auto-pick',
        state: this.state,
        reason: 'question-changed',
        sceneDelta: Math.max(
          sceneDelta,
          stationaryChangeConfirmed ? stationaryDelta * 0.45 : 0,
          darkInk.zoneDelta * 0.6
        ),
        motionDelta,
      };
    }

    // Returned back to the same question after a temporary obstruction
    this.state = 'locked';
    this.stableSamples = 0;
    this.changingSamples = 0;
    this.stationaryChangedSamples = 0;
    return {
      action: 'hold',
      state: this.state,
      reason: 'returned-to-same-scene',
      sceneDelta,
      motionDelta,
    };
  }
}

export interface AutoTriggerGateInput {
  evalAction: SceneEvaluationResult['action'];
  currentOcrFingerprint?: string | null;
  lastAttemptedOcrFingerprint?: string | null;
}

/**
 * Ensures auto-scanning requests AI at most once per settled question:
 * never fires on 'wait-motion', 'hold', or 'skip-blank', and skips duplicate OCR fingerprints
 * until the user moves to the next question.
 */
export function shouldAutoTriggerScan(input: AutoTriggerGateInput): boolean {
  if (input.evalAction !== 'auto-pick') {
    return false;
  }
  const currentFp = input.currentOcrFingerprint?.trim() || '';
  const lastFp = input.lastAttemptedOcrFingerprint?.trim() || '';
  if (currentFp && lastFp && currentFp === lastFp) {
    return false;
  }
  return true;
}

export interface StationaryProbeInput {
  detectorState: SceneDetectorState;
  isAnalyzing: boolean;
  isCaptureBusy?: boolean;
  isBlank: boolean;
  isBlurry: boolean;
  sceneDelta: number;
  stationaryDelta?: number;
  nowMs: number;
  lastProbeAtMs: number;
  lastSolvedAtMs?: number;
}

/**
 * Decides whether a locked stationary camera view should run a silent local OCR check
 * to catch subtle on-screen next-question swaps while avoiding unnecessary scans on static solved frames.
 */
export function shouldProbeStationaryChange(input: StationaryProbeInput): boolean {
  if (
    input.detectorState !== 'locked' ||
    input.isAnalyzing ||
    input.isCaptureBusy ||
    input.isBlank ||
    input.isBlurry
  ) {
    return false;
  }
  const sinceSolve =
    typeof input.lastSolvedAtMs === 'number' && input.lastSolvedAtMs > 0
      ? input.nowMs - input.lastSolvedAtMs
      : Number.POSITIVE_INFINITY;
  if (sinceSolve < 1_000) {
    return false;
  }
  const statDelta = input.stationaryDelta ?? 0;
  // When both shift-tolerant delta and stationary pixel delta indicate an untouched frame,
  // throttle background checks to an infrequent sanity interval instead of re-probing every 1.5s.
  const hasVisibleShiftHint = input.sceneDelta >= 0.015 || statDelta >= 0.055;
  const intervalMs = hasVisibleShiftHint ? 800 : 4_000;
  return input.nowMs - input.lastProbeAtMs >= intervalMs;
}


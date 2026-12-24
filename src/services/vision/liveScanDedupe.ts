import type { ParsedMcqQuestion } from '../../types/study';
import {
  computeSceneDelta,
  computeStationaryTextDelta,
  type FrameThumbSignature,
} from './sceneChangeDetector';
import { computeDarkInkZoneDelta } from './darkInkZoneDetector';

export interface CompletedQuestionSnapshot {
  fingerprint: string;
  question: string;
  options: string[];
}

export interface AutoPickDedupeInput {
  triggerSource: 'auto-pick' | 'manual' | 'upload';
  parsed: ParsedMcqQuestion | null;
  captureSignature?: FrameThumbSignature | null;
  lastAnsweredSignature?: FrameThumbSignature | null;
  lastAttemptedSignature?: FrameThumbSignature | null;
  lastAnsweredQuestion?: string;
  lastAnsweredOptions?: string[];
  lastAnsweredRawOcr?: string;
  lastAttemptedRawOcr?: string;
  lastSolvedAtMs?: number;
  lastAttemptedAtMs?: number;
  nowMs?: number;
  changeSensitivity?: number;
  completedEntries?: ReadonlyArray<CompletedQuestionSnapshot>;
}

export interface AutoPickDedupeDecision {
  skip: boolean;
  reason?:
    | 'partial-ocr-match'
    | 'completed-partial-match'
    | 'visual-delta-too-small'
    | 'post-solve-visual-hold'
    | 'attempt-visual-delta-too-small'
    | 'post-attempt-visual-hold';
  sceneDelta?: number;
}

export interface AutoPickRateGuardInput {
  triggerSource: 'auto-pick' | 'manual' | 'upload';
  nowMs: number;
  apiBackoffUntilMs: number;
  lastAttemptAtMs: number;
  cooldownMs: number;
  recentAutoTimestamps: ReadonlyArray<number>;
  maxAutoPerMinute?: number;
}

export interface AutoPickRateGuardDecision {
  allowed: boolean;
  reason?: 'api-backoff' | 'cooldown' | 'auto-rpm-cap';
  waitMs: number;
  prunedTimestamps: number[];
}

export function computeAutoPickBackoffMs(
  errorCode: string,
  retryAfterMs?: number,
  consecutiveFailures = 1
): number {
  const streak = Math.max(1, Math.min(4, Math.floor(consecutiveFailures)));
  const safeRetryAfter =
    typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? retryAfterMs
      : 0;

  let baseMs = 5_000;
  if (errorCode === 'QUOTA_EXCEEDED') {
    baseMs = 30_000;
  } else if (errorCode === 'PROVIDER_UNAVAILABLE') {
    baseMs = 15_000;
  } else if (errorCode === 'RATE_LIMITED') {
    baseMs = 12_000;
  } else if (errorCode === 'AUTH_ERROR' || errorCode === 'PERMISSION_DENIED') {
    baseMs = 30_000;
  } else if (errorCode === 'TIMEOUT' || errorCode === 'NETWORK_ERROR') {
    baseMs = 8_000;
  } else if (errorCode === 'UNREADABLE') {
    return Math.min(15_000, 4_500 * Math.min(3, streak));
  }

  const scaled = Math.max(safeRetryAfter, baseMs) * Math.min(3, streak);
  return Math.min(60_000, Math.max(4_500, scaled));
}

export interface TransientAutoRetryInput {
  errorCode: string;
  retryAfterMs?: number;
  currentRetryCount: number;
}

export interface TransientAutoRetryDecision {
  shouldRetry: boolean;
  nextRetryCount: number;
  backoffMs: number;
  isRateLimited: boolean;
}

/**
 * Decides whether a failed auto-scan should unlock and retry automatically on the
 * same stationary question without requiring the user to shake/move the device.
 * Strictly bounded per question to protect the 30 RPM quota.
 */
export function decideTransientAutoRetry(
  input: TransientAutoRetryInput
): TransientAutoRetryDecision {
  const code = (input.errorCode || '').toUpperCase();
  const count = Math.max(0, Math.floor(input.currentRetryCount));
  const safeRetryAfter =
    typeof input.retryAfterMs === 'number' && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 0
      ? Math.min(60_000, Math.round(input.retryAfterMs))
      : 0;

  // Never auto-retry permanent/credential/quota/input errors
  if (
    code === 'QUOTA_EXCEEDED' ||
    code === 'AUTH_ERROR' ||
    code === 'PERMISSION_DENIED' ||
    code === 'BAD_REQUEST' ||
    code === 'UNSUPPORTED_IMAGE' ||
    code === 'MODEL_UNAVAILABLE' ||
    code === 'INVALID_RESPONSE'
  ) {
    return { shouldRetry: false, nextRetryCount: count, backoffMs: 0, isRateLimited: false };
  }

  if (code === 'RATE_LIMITED') {
    if (count >= 1) {
      return { shouldRetry: false, nextRetryCount: count, backoffMs: 0, isRateLimited: true };
    }
    return {
      shouldRetry: true,
      nextRetryCount: count + 1,
      backoffMs: Math.max(safeRetryAfter, 12_000),
      isRateLimited: true,
    };
  }

  if (code === 'PROVIDER_UNAVAILABLE') {
    if (count >= 1) {
      return { shouldRetry: false, nextRetryCount: count, backoffMs: 0, isRateLimited: false };
    }
    return {
      shouldRetry: true,
      nextRetryCount: count + 1,
      backoffMs: Math.max(safeRetryAfter, 10_000),
      isRateLimited: false,
    };
  }

  // Transient network blip, timeout, or temporary server error:
  // allow up to 2 calm automatic retries on the same steady question.
  if (
    code === 'NETWORK_ERROR' ||
    code === 'TIMEOUT' ||
    code === 'API_ERROR' ||
    code === 'ERROR'
  ) {
    if (count >= 2) {
      return { shouldRetry: false, nextRetryCount: count, backoffMs: 0, isRateLimited: false };
    }
    const baseMs = code === 'TIMEOUT' ? 3_500 : 3_000;
    const backoffMs = Math.max(safeRetryAfter, baseMs * (count + 1));
    return {
      shouldRetry: true,
      nextRetryCount: count + 1,
      backoffMs: Math.min(12_000, backoffMs),
      isRateLimited: false,
    };
  }

  return { shouldRetry: false, nextRetryCount: count, backoffMs: 0, isRateLimited: false };
}

export function canRunAutoPickAttempt(input: AutoPickRateGuardInput): AutoPickRateGuardDecision {
  const windowMs = 60_000;
  const prunedTimestamps = input.recentAutoTimestamps.filter(
    (ts) => Number.isFinite(ts) && ts > input.nowMs - windowMs && ts <= input.nowMs
  );

  if (input.triggerSource !== 'auto-pick') {
    return { allowed: true, waitMs: 0, prunedTimestamps };
  }

  if (input.apiBackoffUntilMs > input.nowMs) {
    return {
      allowed: false,
      reason: 'api-backoff',
      waitMs: input.apiBackoffUntilMs - input.nowMs,
      prunedTimestamps,
    };
  }

  const effectiveCooldownMs = Math.max(1_800, input.cooldownMs || 0);
  if (input.lastAttemptAtMs > 0 && input.nowMs - input.lastAttemptAtMs < effectiveCooldownMs) {
    return {
      allowed: false,
      reason: 'cooldown',
      waitMs: effectiveCooldownMs - (input.nowMs - input.lastAttemptAtMs),
      prunedTimestamps,
    };
  }

  const maxAutoPerMinute = Math.max(4, Math.min(20, input.maxAutoPerMinute ?? 10));
  if (prunedTimestamps.length >= maxAutoPerMinute) {
    const oldest = prunedTimestamps[0] ?? input.nowMs;
    return {
      allowed: false,
      reason: 'auto-rpm-cap',
      waitMs: Math.max(1_000, oldest + windowMs - input.nowMs),
      prunedTimestamps,
    };
  }

  return { allowed: true, waitMs: 0, prunedTimestamps };
}

export const MAX_REQUESTS_PER_SINGLE_QUESTION = 3;

export function canAttemptQuestionBudget(
  attemptCounts: ReadonlyMap<string, number>,
  questionKey: string,
  maxRequests = MAX_REQUESTS_PER_SINGLE_QUESTION
): boolean {
  const cleanKey = questionKey.trim();
  if (!cleanKey) return true;
  return (attemptCounts.get(cleanKey) ?? 0) < Math.max(1, maxRequests);
}

export function recordQuestionBudgetAttempt(
  attemptCounts: Map<string, number>,
  questionKey: string
): number {
  const cleanKey = questionKey.trim();
  if (!cleanKey) return 1;
  const next = (attemptCounts.get(cleanKey) ?? 0) + 1;
  attemptCounts.set(cleanKey, next);
  if (attemptCounts.size > 60) {
    const firstKey = attemptCounts.keys().next().value;
    if (typeof firstKey === 'string') {
      attemptCounts.delete(firstKey);
    }
  }
  return next;
}

const NEGATION_WORD_RE = /\b(?:not|never|except|false|incorrect|least|without)\b/gi;
const NUMERIC_TOKEN_RE = /(?:^|[^\w.])(-?\d+(?:\.\d+)?)(?=$|[^\w.])/g;

export function extractExplicitQuestionNumber(text: string): number | null {
  if (!text) return null;
  const qHeader =
    /(?:^|\n)\s*(?:question\s*(?:no\.?|number|#)?|q\.?)\s*(\d{1,3})\b/i.exec(text) ??
    /^\s*(\d{1,3})\s*[.)]\s+\S/.exec(text);
  if (!qHeader) return null;
  const parsed = Number.parseInt(qHeader[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function extractNormalizedWordsAndNumbers(text: string): {
  words: string[];
  numbers: string[];
  negations: string[];
} {
  const lower = text
    .toLowerCase()
    .replace(/\bsaved\s*:?\s*\d+\s*(?:seconds?|secs?|minutes?|mins?)\s*ago\b/g, ' ')
    .replace(/\bassessment\s+time\s*:?\s*\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, ' ')
    .replace(/(^|\s)\d{8,14}(?=\s|$)/g, '$1')
    .replace(/_{2,}/g, '___');
  const negations = Array.from(lower.matchAll(NEGATION_WORD_RE))
    .map((m) => m[0].toLowerCase())
    .sort();
  const numbers = Array.from(lower.matchAll(NUMERIC_TOKEN_RE))
    .map((m) => m[1])
    .sort();
  const words = lower
    .replace(/[^a-z0-9.+-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2 || /^\d+$/.test(w));

  return { words, numbers, negations };
}

function hasIncompatibleNumbersOrNegation(
  a: ReturnType<typeof extractNormalizedWordsAndNumbers>,
  b: ReturnType<typeof extractNormalizedWordsAndNumbers>
): boolean {
  if (a.negations.join('|') !== b.negations.join('|')) {
    return true;
  }
  // If both texts contain explicit numbers and they differ (e.g. 2x+4=10 vs 2x+4=12), treat as distinct.
  if (a.numbers.length > 0 && b.numbers.length > 0) {
    const aSet = new Set(a.numbers);
    const bSet = new Set(b.numbers);
    const sameCount = a.numbers.every((n) => bSet.has(n)) && b.numbers.every((n) => aSet.has(n));
    if (!sameCount) {
      return true;
    }
  }
  return false;
}

export function isSimilarPartialOcrText(
  candidateText: string,
  referenceText: string,
  minOverlapRatio = 0.58
): boolean {
  const cleanCandidate = candidateText.trim();
  const cleanRef = referenceText.trim();
  if (!cleanCandidate || !cleanRef) return false;

  const qNumCand = extractExplicitQuestionNumber(cleanCandidate);
  const qNumRef = extractExplicitQuestionNumber(cleanRef);
  if (qNumCand !== null && qNumRef !== null && qNumCand !== qNumRef) {
    return false;
  }

  const cand = extractNormalizedWordsAndNumbers(cleanCandidate);
  const ref = extractNormalizedWordsAndNumbers(cleanRef);

  if (cand.words.length < 3 || ref.words.length < 3) {
    return false;
  }
  if (hasIncompatibleNumbersOrNegation(cand, ref)) {
    return false;
  }

  const candSet = new Set(cand.words);
  const refSet = new Set(ref.words);
  let sharedCount = 0;
  for (const w of candSet) {
    if (refSet.has(w)) {
      sharedCount += 1;
    }
  }

  const minUnique = Math.min(candSet.size, refSet.size);
  if (minUnique === 0) return false;

  const shorterCoverage = sharedCount / minUnique;
  const maxUnique = Math.max(candSet.size, refSet.size);
  const balancedOverlap = sharedCount / maxUnique;

  return (
    (sharedCount >= 4 && shorterCoverage >= minOverlapRatio) ||
    balancedOverlap >= minOverlapRatio
  );
}

/**
 * Prevents live camera auto-picking from repeatedly hitting the AI API for the same
 * visible question — even when OCR fails to validate a full MCQ or returns noisy partial text.
 * Manual "Scan Frame" and file uploads bypass this lock intentionally.
 */
export function shouldSkipAutoPickDuplicate(
  input: AutoPickDedupeInput
): AutoPickDedupeDecision {
  if (input.triggerSource !== 'auto-pick') {
    return { skip: false };
  }

  const candidateText = input.parsed
    ? [input.parsed.rawText, input.parsed.question, ...(input.parsed.options ?? [])]
        .filter(Boolean)
        .join('\n')
    : '';

  const lastAnsweredCombined = [
    input.lastAnsweredQuestion ?? '',
    ...(input.lastAnsweredOptions ?? []),
  ]
    .filter(Boolean)
    .join('\n');

  if (candidateText) {
    const overlapFloor = input.parsed?.isValidPracticeQuestion ? 0.78 : 0.58;
    if (
      lastAnsweredCombined &&
      isSimilarPartialOcrText(candidateText, lastAnsweredCombined, overlapFloor)
    ) {
      return { skip: true, reason: 'partial-ocr-match' };
    }
    if (
      input.lastAnsweredRawOcr &&
      isSimilarPartialOcrText(candidateText, input.lastAnsweredRawOcr, overlapFloor)
    ) {
      return { skip: true, reason: 'partial-ocr-match' };
    }
    if (
      input.lastAttemptedRawOcr &&
      isSimilarPartialOcrText(
        candidateText,
        input.lastAttemptedRawOcr,
        input.parsed?.isValidPracticeQuestion ? 0.82 : 0.68
      )
    ) {
      return { skip: true, reason: 'partial-ocr-match' };
    }
    if (input.completedEntries && input.completedEntries.length > 0) {
      for (const entry of input.completedEntries) {
        const entryText = [entry.question, ...(entry.options ?? [])].filter(Boolean).join(' ');
        if (entryText && isSimilarPartialOcrText(candidateText, entryText, 0.78)) {
          return { skip: true, reason: 'completed-partial-match' };
        }
      }
    }
  }

  const qNumCandidate =
    extractExplicitQuestionNumber(input.parsed?.rawText ?? '') ??
    extractExplicitQuestionNumber(candidateText);
  const qNumAnswered =
    extractExplicitQuestionNumber(input.lastAnsweredRawOcr ?? '') ??
    extractExplicitQuestionNumber(lastAnsweredCombined);
  const qNumExplicitlyChanged =
    qNumCandidate !== null && qNumAnswered !== null && qNumCandidate !== qNumAnswered;

  if (
    (!input.parsed || !input.parsed.isValidPracticeQuestion) &&
    input.captureSignature &&
    !qNumExplicitlyChanged
  ) {
    const sensitivity = Math.max(0.035, input.changeSensitivity ?? 0.05);
    const minDistinctVisualDelta = Math.max(0.042, sensitivity * 0.95);
    const minStationaryTextDelta = 0.16;
    const minDarkInkZoneDelta = 0.11;
    const nowMs = input.nowMs ?? Date.now();

    if (input.lastAnsweredSignature) {
      const delta = computeSceneDelta(input.lastAnsweredSignature, input.captureSignature);
      const statDelta = computeStationaryTextDelta(
        input.lastAnsweredSignature,
        input.captureSignature
      );
      const darkInkDelta = computeDarkInkZoneDelta(
        input.lastAnsweredSignature.darkInkZones,
        input.captureSignature.darkInkZones
      ).zoneDelta;
      if (
        delta < minDistinctVisualDelta &&
        statDelta < minStationaryTextDelta &&
        darkInkDelta < minDarkInkZoneDelta
      ) {
        return {
          skip: true,
          reason: 'visual-delta-too-small',
          sceneDelta: Math.max(delta, darkInkDelta * 0.6),
        };
      }

      const elapsedSinceSolve =
        typeof input.lastSolvedAtMs === 'number' && input.lastSolvedAtMs > 0
          ? nowMs - input.lastSolvedAtMs
          : Number.POSITIVE_INFINITY;
      if (
        elapsedSinceSolve < 900 &&
        delta < 0.08 &&
        statDelta < minStationaryTextDelta &&
        darkInkDelta < minDarkInkZoneDelta
      ) {
        return {
          skip: true,
          reason: 'post-solve-visual-hold',
          sceneDelta: Math.max(delta, darkInkDelta * 0.6),
        };
      }
    }

    if (input.lastAttemptedSignature) {
      const attemptDelta = computeSceneDelta(input.lastAttemptedSignature, input.captureSignature);
      const attemptStatDelta = computeStationaryTextDelta(
        input.lastAttemptedSignature,
        input.captureSignature
      );
      const attemptDarkInkDelta = computeDarkInkZoneDelta(
        input.lastAttemptedSignature.darkInkZones,
        input.captureSignature.darkInkZones
      ).zoneDelta;
      if (
        attemptDelta < minDistinctVisualDelta &&
        attemptStatDelta < minStationaryTextDelta &&
        attemptDarkInkDelta < minDarkInkZoneDelta
      ) {
        return {
          skip: true,
          reason: 'attempt-visual-delta-too-small',
          sceneDelta: Math.max(attemptDelta, attemptDarkInkDelta * 0.6),
        };
      }

      const elapsedSinceAttempt =
        typeof input.lastAttemptedAtMs === 'number' && input.lastAttemptedAtMs > 0
          ? nowMs - input.lastAttemptedAtMs
          : Number.POSITIVE_INFINITY;
      if (
        elapsedSinceAttempt < 900 &&
        attemptDelta < 0.08 &&
        attemptStatDelta < minStationaryTextDelta &&
        attemptDarkInkDelta < minDarkInkZoneDelta
      ) {
        return {
          skip: true,
          reason: 'post-attempt-visual-hold',
          sceneDelta: Math.max(attemptDelta, attemptDarkInkDelta * 0.6),
        };
      }
    }
  }

  return { skip: false };
}

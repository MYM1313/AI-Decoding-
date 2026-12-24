/**
 * Pure resilience policy constants & helpers for continuous multi-hour scanning.
 * Guarantees the live scanner never stalls for 2-3 minutes showing "Solving..."
 * and always recovers automatically from hung requests, 503 outages, or 429 bursts.
 */

export const LIVE_ANALYZE_TIMEOUT_MS = 24_000;
export const LIVE_ANALYSIS_WATCHDOG_MS = 28_000;
export const LIVE_CAPTURE_WATCHDOG_MS = 16_000;

export const MAX_LIVE_TRANSIENT_BACKOFF_MS = 10_000;
export const MAX_LIVE_RATE_LIMIT_BACKOFF_MS = 15_000;
export const MAX_LIVE_CONSECUTIVE_WAIT_MS = 15_000;

const TRANSIENT_REFUNDABLE_ERROR_CODES = new Set([
  'TIMEOUT',
  'NETWORK_ERROR',
  'PROVIDER_UNAVAILABLE',
  'RATE_LIMITED',
]);

/**
 * Caps client-side auto-scan backoff so upstream Retry-After headers (e.g. 120s)
 * or failure streaks never freeze continuous scanning for minutes.
 */
export function capLiveBackoffMs(errorCode: string, rawBackoffMs: number): number {
  const code = (errorCode || '').toUpperCase();
  const safeRaw =
    Number.isFinite(rawBackoffMs) && rawBackoffMs > 0 ? Math.round(rawBackoffMs) : 3_000;

  let ceiling = MAX_LIVE_CONSECUTIVE_WAIT_MS;
  if (code === 'RATE_LIMITED' || code === 'PROVIDER_UNAVAILABLE') {
    ceiling = MAX_LIVE_RATE_LIMIT_BACKOFF_MS;
  } else if (code === 'TIMEOUT' || code === 'NETWORK_ERROR' || code === 'API_ERROR' || code === 'ERROR') {
    ceiling = MAX_LIVE_TRANSIENT_BACKOFF_MS;
  } else if (code === 'QUOTA_EXCEEDED' || code === 'AUTH_ERROR' || code === 'PERMISSION_DENIED') {
    ceiling = 20_000;
  }

  return Math.max(1_500, Math.min(ceiling, safeRaw));
}

export function isAnalysisWatchdogExpired(
  startedAtMs: number,
  nowMs: number,
  watchdogMs = LIVE_ANALYSIS_WATCHDOG_MS
): boolean {
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return false;
  return nowMs - startedAtMs >= Math.max(1_000, watchdogMs);
}

export function isCaptureWatchdogExpired(
  startedAtMs: number,
  nowMs: number,
  watchdogMs = LIVE_CAPTURE_WATCHDOG_MS
): boolean {
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return false;
  return nowMs - startedAtMs >= Math.max(1_000, watchdogMs);
}

/**
 * Errors caused by transient upstream/network conditions should not permanently
 * exhaust a question's 1..3 accuracy budget during a multi-hour continuous session.
 */
export function shouldRefundQuestionBudgetOnError(errorCode: string): boolean {
  return TRANSIENT_REFUNDABLE_ERROR_CODES.has((errorCode || '').toUpperCase());
}

/**
 * Decrements a question's attempt count by 1 (minimum 0) after a transient outage
 * so the scanner can keep retrying automatically once the brief backoff finishes.
 */
export function refundQuestionBudgetAttempt(
  attemptCounts: Map<string, number>,
  questionKey: string
): number {
  const cleanKey = questionKey.trim();
  if (!cleanKey) return 0;
  const current = attemptCounts.get(cleanKey) ?? 0;
  const next = Math.max(0, current - 1);
  if (next === 0) {
    attemptCounts.delete(cleanKey);
  } else {
    attemptCounts.set(cleanKey, next);
  }
  return next;
}

/**
 * Returns the honest pipeline status to display during retry backoff waits.
 * Uses 'throttled' instead of 'processing-question' so the HUD and Companion
 * never falsely display "Solving..." while waiting between retries.
 */
export function resolveRetryWaitStatus(): 'throttled' {
  return 'throttled';
}

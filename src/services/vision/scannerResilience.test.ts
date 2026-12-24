import assert from 'node:assert/strict';
import test from 'node:test';
import {
  capLiveBackoffMs,
  isAnalysisWatchdogExpired,
  isCaptureWatchdogExpired,
  LIVE_ANALYSIS_WATCHDOG_MS,
  LIVE_CAPTURE_WATCHDOG_MS,
  MAX_LIVE_RATE_LIMIT_BACKOFF_MS,
  MAX_LIVE_TRANSIENT_BACKOFF_MS,
  refundQuestionBudgetAttempt,
  resolveRetryWaitStatus,
  shouldRefundQuestionBudgetOnError,
} from './scannerResilience';
import { decideTransientAutoRetry } from './liveScanDedupe';

test('capLiveBackoffMs prevents 2-3 minute Retry-After or failure streak freezes', () => {
  // Huge 120s Retry-After on 429 or 503 must be capped at 15s for continuous scanning
  assert.equal(capLiveBackoffMs('RATE_LIMITED', 120_000), MAX_LIVE_RATE_LIMIT_BACKOFF_MS);
  assert.equal(capLiveBackoffMs('PROVIDER_UNAVAILABLE', 90_000), MAX_LIVE_RATE_LIMIT_BACKOFF_MS);

  // Transient network/timeout errors capped at 10s
  assert.equal(capLiveBackoffMs('TIMEOUT', 60_000), MAX_LIVE_TRANSIENT_BACKOFF_MS);
  assert.equal(capLiveBackoffMs('NETWORK_ERROR', 45_000), MAX_LIVE_TRANSIENT_BACKOFF_MS);

  // Never drops below 1.5s floor
  assert.equal(capLiveBackoffMs('TIMEOUT', 100), 1_500);
  assert.equal(capLiveBackoffMs('RATE_LIMITED', Number.NaN), 3_000);
});

test('analysis and capture watchdogs fire deterministically once expired', () => {
  assert.equal(isAnalysisWatchdogExpired(0, 999_999), false);
  assert.equal(isAnalysisWatchdogExpired(1_000, 1_000 + LIVE_ANALYSIS_WATCHDOG_MS - 1), false);
  assert.equal(isAnalysisWatchdogExpired(1_000, 1_000 + LIVE_ANALYSIS_WATCHDOG_MS), true);

  assert.equal(isCaptureWatchdogExpired(0, 999_999), false);
  assert.equal(isCaptureWatchdogExpired(2_000, 2_000 + LIVE_CAPTURE_WATCHDOG_MS - 1), false);
  assert.equal(isCaptureWatchdogExpired(2_000, 2_000 + LIVE_CAPTURE_WATCHDOG_MS), true);
});

test('transient outages refund question attempt budgets so questions are never permanently locked out', () => {
  assert.equal(shouldRefundQuestionBudgetOnError('TIMEOUT'), true);
  assert.equal(shouldRefundQuestionBudgetOnError('NETWORK_ERROR'), true);
  assert.equal(shouldRefundQuestionBudgetOnError('PROVIDER_UNAVAILABLE'), true);
  assert.equal(shouldRefundQuestionBudgetOnError('RATE_LIMITED'), true);
  assert.equal(shouldRefundQuestionBudgetOnError('BAD_REQUEST'), false);

  const counts = new Map<string, number>();
  counts.set('q-1', 2);
  assert.equal(refundQuestionBudgetAttempt(counts, 'q-1'), 1);
  assert.equal(refundQuestionBudgetAttempt(counts, 'q-1'), 0);
  assert.equal(counts.has('q-1'), false);
});

test('resolveRetryWaitStatus returns throttled instead of falsely showing Solving...', () => {
  assert.equal(resolveRetryWaitStatus(), 'throttled');
});

test('simulated 3-hour endurance run (10,800 ticks) with mixed outages, Retry-After: 120s, and hung calls recovers with zero stuck locks', () => {
  const TOTAL_SECONDS = 3 * 60 * 60; // 10,800 seconds (3 hours)
  const MAX_ATTEMPT_MAP_SIZE = 60;

  let isAnalyzing = false;
  let analyzingStartedAtMs = 0;
  let isCaptureBusy = false;
  let captureBusyStartedAtMs = 0;
  let backoffUntilMs = 0;
  let transientRetryStreak = 0;
  let currentStatus: 'idle' | 'processing-question' | 'throttled' | 'answer-received' = 'idle';

  const attemptCounts = new Map<string, number>();
  let solvedCount = 0;
  let watchdogRecoveries = 0;
  let maxObservedBackoffMs = 0;
  let maxObservedAttemptMapSize = 0;
  let longestSolvingDurationMs = 0;
  let maxBackoffWaitMs = 0;
  let currentBackoffStartMs = 0;
  let wasInBackoff = false;

  const setAttemptCount = (key: string, val: number) => {
    attemptCounts.set(key, val);
    while (attemptCounts.size > MAX_ATTEMPT_MAP_SIZE) {
      const oldest = attemptCounts.keys().next().value;
      if (oldest === undefined) break;
      attemptCounts.delete(oldest);
    }
    maxObservedAttemptMapSize = Math.max(maxObservedAttemptMapSize, attemptCounts.size);
  };

  for (let sec = 0; sec < TOTAL_SECONDS; sec += 1) {
    const nowMs = sec * 1000;
    const questionIndex = Math.floor(sec / 10); // New question every 10s => 1,080 questions
    const qKey = `q-${questionIndex}`;

    // Watchdog recovery checks (identical logic to ContinuousScanner tick)
    if (isAnalyzing && isAnalysisWatchdogExpired(analyzingStartedAtMs, nowMs)) {
      isAnalyzing = false;
      analyzingStartedAtMs = 0;
      watchdogRecoveries += 1;
      const capped = capLiveBackoffMs('TIMEOUT', 3_000);
      backoffUntilMs = nowMs + capped;
      currentBackoffStartMs = nowMs;
      wasInBackoff = true;
      currentStatus = resolveRetryWaitStatus();
      maxObservedBackoffMs = Math.max(maxObservedBackoffMs, capped);
    }

    if (isCaptureBusy && isCaptureWatchdogExpired(captureBusyStartedAtMs, nowMs)) {
      isCaptureBusy = false;
      captureBusyStartedAtMs = 0;
      watchdogRecoveries += 1;
    }

    // Track longest active "Solving..." period
    if (isAnalyzing && currentStatus === 'processing-question') {
      longestSolvingDurationMs = Math.max(longestSolvingDurationMs, nowMs - analyzingStartedAtMs);
    }

    // Track backoff exit
    if (nowMs < backoffUntilMs) {
      maxBackoffWaitMs = Math.max(maxBackoffWaitMs, nowMs - currentBackoffStartMs);
      continue;
    } else if (wasInBackoff) {
      wasInBackoff = false;
      currentStatus = 'idle';
    }

    // Simulate OCR capture stall on 1 out of every 500 ticks
    if (!isCaptureBusy && sec % 500 === 17) {
      isCaptureBusy = true;
      captureBusyStartedAtMs = nowMs;
      continue;
    }
    if (isCaptureBusy) continue;

    // Start new scan attempt when idle
    if (!isAnalyzing && (attemptCounts.get(qKey) ?? 0) < 3) {
      isAnalyzing = true;
      analyzingStartedAtMs = nowMs;
      currentStatus = 'processing-question';
      setAttemptCount(qKey, (attemptCounts.get(qKey) ?? 0) + 1);

      // Inject deterministic failures: hung request, 503 outage, 429 w/ Retry-After: 120s, timeout
      if (sec % 360 === 30) {
        // Hung upstream promise -> never settles, watchdog MUST clear it at 28s
        continue;
      }

      if (sec % 45 === 10) {
        // 429 with extreme 120s Retry-After
        isAnalyzing = false;
        analyzingStartedAtMs = 0;
        transientRetryStreak += 1;
        const decision = decideTransientAutoRetry({
          errorCode: 'RATE_LIMITED',
          retryAfterMs: 120_000,
          currentRetryCount: Math.max(0, transientRetryStreak - 1),
        });
        const capped = capLiveBackoffMs('RATE_LIMITED', decision.backoffMs);
        backoffUntilMs = nowMs + capped;
        currentBackoffStartMs = nowMs;
        wasInBackoff = true;
        currentStatus = resolveRetryWaitStatus();
        maxObservedBackoffMs = Math.max(maxObservedBackoffMs, capped);
        if (shouldRefundQuestionBudgetOnError('RATE_LIMITED')) {
          refundQuestionBudgetAttempt(attemptCounts, qKey);
        }
        continue;
      }

      if (sec % 37 === 5) {
        // 503 outage
        isAnalyzing = false;
        analyzingStartedAtMs = 0;
        transientRetryStreak += 1;
        const capped = capLiveBackoffMs('PROVIDER_UNAVAILABLE', 45_000);
        backoffUntilMs = nowMs + capped;
        currentBackoffStartMs = nowMs;
        wasInBackoff = true;
        currentStatus = resolveRetryWaitStatus();
        maxObservedBackoffMs = Math.max(maxObservedBackoffMs, capped);
        if (shouldRefundQuestionBudgetOnError('PROVIDER_UNAVAILABLE')) {
          refundQuestionBudgetAttempt(attemptCounts, qKey);
        }
        continue;
      }

      // Normal fast answer
      isAnalyzing = false;
      analyzingStartedAtMs = 0;
      transientRetryStreak = 0;
      solvedCount += 1;
      currentStatus = 'answer-received';
    }
  }

  assert.ok(solvedCount >= 600, `Expected hundreds of solved questions across 3h, got ${solvedCount}`);
  assert.ok(watchdogRecoveries >= 25, `Expected watchdog recoveries for hung calls & OCR stalls, got ${watchdogRecoveries}`);
  assert.ok(maxObservedBackoffMs <= MAX_LIVE_RATE_LIMIT_BACKOFF_MS, `Backoff exceeded 15s cap: ${maxObservedBackoffMs}ms`);
  assert.ok(maxBackoffWaitMs <= MAX_LIVE_RATE_LIMIT_BACKOFF_MS, `Observed wait exceeded 15s cap: ${maxBackoffWaitMs}ms`);
  assert.ok(longestSolvingDurationMs <= LIVE_ANALYSIS_WATCHDOG_MS, `Solving state stuck past watchdog: ${longestSolvingDurationMs}ms`);
  assert.ok(maxObservedAttemptMapSize <= MAX_ATTEMPT_MAP_SIZE, `Attempt map leaked beyond cap: ${maxObservedAttemptMapSize}`);
});

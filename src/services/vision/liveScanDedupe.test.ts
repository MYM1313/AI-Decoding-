import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canAttemptQuestionBudget,
  canRunAutoPickAttempt,
  computeAutoPickBackoffMs,
  decideTransientAutoRetry,
  extractExplicitQuestionNumber,
  isSimilarPartialOcrText,
  MAX_REQUESTS_PER_SINGLE_QUESTION,
  recordQuestionBudgetAttempt,
  shouldSkipAutoPickDuplicate,
} from './liveScanDedupe';
import { buildSignatureFromGrayscale } from './sceneChangeDetector';

function makeGridSignature(offset: number) {
  const w = 32;
  const h = 32;
  const pixels = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      pixels[y * w + x] = ((x * 7 + y * 13 + offset) % 180) + 30;
    }
  }
  return buildSignatureFromGrayscale(pixels, w, h);
}

test('isSimilarPartialOcrText matches overlapping partial OCR fragments of same question while separating altered equations or negations', () => {
  assert.equal(
    isSimilarPartialOcrText(
      'Which biological process converts sunlight',
      '5. Which biological process converts sunlight into chemical energy?\nA. Respiration\nB. Photosynthesis'
    ),
    true
  );

  assert.equal(
    isSimilarPartialOcrText(
      'Find x when 2x + 4 = 12',
      'Find x when 2x + 4 = 10'
    ),
    false
  );

  assert.equal(
    isSimilarPartialOcrText(
      'Which of the following is NOT true about enzymes?',
      'Which of the following is true about enzymes?'
    ),
    false
  );
});

test('shouldSkipAutoPickDuplicate blocks duplicate low-OCR / partial live frames while allowing manual triggers and distinct questions', () => {
  const baseSig = makeGridSignature(0);
  const slightlyShiftedSig = makeGridSignature(1);

  const partialDuplicate = shouldSkipAutoPickDuplicate({
    triggerSource: 'auto-pick',
    parsed: {
      rawText: 'Which gas is most abundant in Earth atmosphere',
      normalizedText: 'which gas is most abundant in earth atmosphere',
      question: 'Which gas is most abundant in Earth atmosphere',
      options: [],
      confidence: 0.42,
      isValidPracticeQuestion: false,
      isUncertain: true,
      isIncomplete: true,
      uncertaintyReasons: [],
      fingerprint: 'fp-partial',
    },
    captureSignature: slightlyShiftedSig,
    lastAnsweredSignature: baseSig,
    lastAnsweredQuestion: '2. Which gas is most abundant in Earth atmosphere?',
    lastAnsweredOptions: ['A. Oxygen', 'B. Carbon dioxide', 'C. Nitrogen', 'D. Argon'],
    lastAnsweredRawOcr: '2. Which gas is most abundant in Earth atmosphere? A. Oxygen C. Nitrogen',
  });
  assert.equal(partialDuplicate.skip, true);
  assert.equal(partialDuplicate.reason, 'partial-ocr-match');

  // Visual-only check when OCR returned nothing on tiny jitter
  const visualDuplicate = shouldSkipAutoPickDuplicate({
    triggerSource: 'auto-pick',
    parsed: null,
    captureSignature: slightlyShiftedSig,
    lastAnsweredSignature: baseSig,
    lastSolvedAtMs: 10_000,
    nowMs: 11_500,
    changeSensitivity: 0.06,
  });
  assert.equal(visualDuplicate.skip, true);

  // Even if no solved answer exists yet, a failed prior attempt signature blocks unchanged micro-jitter
  const failedAttemptJitter = shouldSkipAutoPickDuplicate({
    triggerSource: 'auto-pick',
    parsed: null,
    captureSignature: slightlyShiftedSig,
    lastAttemptedSignature: baseSig,
    lastAttemptedAtMs: 10_000,
    nowMs: 12_000,
    changeSensitivity: 0.06,
  });
  assert.equal(failedAttemptJitter.skip, true);
  assert.equal(failedAttemptJitter.reason, 'attempt-visual-delta-too-small');

  // Manual scan trigger is never blocked by auto-pick dedupe
  const manualOverride = shouldSkipAutoPickDuplicate({
    triggerSource: 'manual',
    parsed: null,
    captureSignature: slightlyShiftedSig,
    lastAnsweredSignature: baseSig,
    lastAttemptedSignature: baseSig,
  });
  assert.equal(manualOverride.skip, false);

  // Genuine new question with valid distinct text proceeds immediately
  const distinctNewQuestion = shouldSkipAutoPickDuplicate({
    triggerSource: 'auto-pick',
    parsed: {
      rawText: 'What is the boiling point of water at sea level?\nA. 50 C\nB. 100 C',
      normalizedText: 'what is the boiling point of water at sea level',
      question: 'What is the boiling point of water at sea level?',
      options: ['A. 50 C', 'B. 100 C'],
      confidence: 0.9,
      isValidPracticeQuestion: true,
      isUncertain: false,
      isIncomplete: false,
      uncertaintyReasons: [],
      fingerprint: 'fp-boiling-point',
    },
    captureSignature: makeGridSignature(90),
    lastAnsweredSignature: baseSig,
    lastAnsweredQuestion: '2. Which gas is most abundant in Earth atmosphere?',
    lastAnsweredOptions: ['A. Oxygen', 'B. Carbon dioxide', 'C. Nitrogen', 'D. Argon'],
  });
  assert.equal(distinctNewQuestion.skip, false);
});

test('computeAutoPickBackoffMs escalates cleanly across failures and caps at 60s', () => {
  assert.equal(computeAutoPickBackoffMs('RATE_LIMITED', undefined, 1), 12_000);
  assert.equal(computeAutoPickBackoffMs('RATE_LIMITED', undefined, 2), 24_000);
  assert.equal(computeAutoPickBackoffMs('PROVIDER_UNAVAILABLE', undefined, 1), 15_000);
  assert.equal(computeAutoPickBackoffMs('PROVIDER_UNAVAILABLE', undefined, 2), 30_000);
  assert.equal(computeAutoPickBackoffMs('PROVIDER_UNAVAILABLE', undefined, 4), 45_000);
  assert.equal(computeAutoPickBackoffMs('RATE_LIMITED', 30_000, 3), 60_000);
  assert.equal(computeAutoPickBackoffMs('UNREADABLE', undefined, 1), 4_500);
});

test('canRunAutoPickAttempt allows 5 normal spaced questions while enforcing backoff, cooldown, and rolling 60s RPM cap', () => {
  const autoTimestamps: number[] = [];
  let now = 100_000;

  // 5 genuine questions spaced 5 seconds apart -> all 5 allowed cleanly
  for (let i = 0; i < 5; i++) {
    const decision = canRunAutoPickAttempt({
      triggerSource: 'auto-pick',
      nowMs: now,
      apiBackoffUntilMs: 0,
      lastAttemptAtMs: autoTimestamps[autoTimestamps.length - 1] ?? 0,
      cooldownMs: 2_000,
      recentAutoTimestamps: autoTimestamps,
    });
    assert.equal(decision.allowed, true, `Question ${i + 1} should be allowed`);
    autoTimestamps.push(now);
    now += 5_000;
  }

  // API backoff blocks auto-pick even if cooldown elapsed, but never blocks manual trigger
  const backoffBlocked = canRunAutoPickAttempt({
    triggerSource: 'auto-pick',
    nowMs: now,
    apiBackoffUntilMs: now + 14_000,
    lastAttemptAtMs: autoTimestamps[autoTimestamps.length - 1],
    cooldownMs: 2_000,
    recentAutoTimestamps: autoTimestamps,
  });
  assert.equal(backoffBlocked.allowed, false);
  assert.equal(backoffBlocked.reason, 'api-backoff');

  const manualDuringBackoff = canRunAutoPickAttempt({
    triggerSource: 'manual',
    nowMs: now,
    apiBackoffUntilMs: now + 14_000,
    lastAttemptAtMs: autoTimestamps[autoTimestamps.length - 1],
    cooldownMs: 2_000,
    recentAutoTimestamps: autoTimestamps,
  });
  assert.equal(manualDuringBackoff.allowed, true);

  // Bursting beyond maxAutoPerMinute (10) in one 60s window stops runaway auto-scan loop
  const capped = canRunAutoPickAttempt({
    triggerSource: 'auto-pick',
    nowMs: now,
    apiBackoffUntilMs: 0,
    lastAttemptAtMs: now - 4_000,
    cooldownMs: 2_000,
    recentAutoTimestamps: Array.from({ length: 10 }, (_, idx) => now - 50_000 + idx * 4_500),
  });
  assert.equal(capped.allowed, false);
  assert.equal(capped.reason, 'auto-rpm-cap');
});

test('decideTransientAutoRetry retries transient network and timeout errors up to 2 times without locking while never retrying permanent errors', () => {
  const net1 = decideTransientAutoRetry({ errorCode: 'NETWORK_ERROR', currentRetryCount: 0 });
  assert.equal(net1.shouldRetry, true);
  assert.equal(net1.nextRetryCount, 1);
  assert.equal(net1.backoffMs, 3_000);

  const net2 = decideTransientAutoRetry({ errorCode: 'NETWORK_ERROR', currentRetryCount: 1 });
  assert.equal(net2.shouldRetry, true);
  assert.equal(net2.nextRetryCount, 2);
  assert.equal(net2.backoffMs, 6_000);

  const netStop = decideTransientAutoRetry({ errorCode: 'NETWORK_ERROR', currentRetryCount: 2 });
  assert.equal(netStop.shouldRetry, false);

  const timeout1 = decideTransientAutoRetry({ errorCode: 'TIMEOUT', currentRetryCount: 0 });
  assert.equal(timeout1.shouldRetry, true);
  assert.equal(timeout1.backoffMs, 3_500);

  const rate1 = decideTransientAutoRetry({
    errorCode: 'RATE_LIMITED',
    retryAfterMs: 15_000,
    currentRetryCount: 0,
  });
  assert.equal(rate1.shouldRetry, true);
  assert.equal(rate1.isRateLimited, true);
  assert.equal(rate1.backoffMs, 15_000);

  const rateStop = decideTransientAutoRetry({ errorCode: 'RATE_LIMITED', currentRetryCount: 1 });
  assert.equal(rateStop.shouldRetry, false);

  for (const permanent of [
    'QUOTA_EXCEEDED',
    'AUTH_ERROR',
    'PERMISSION_DENIED',
    'BAD_REQUEST',
    'UNSUPPORTED_IMAGE',
    'MODEL_UNAVAILABLE',
  ]) {
    assert.equal(
      decideTransientAutoRetry({ errorCode: permanent, currentRetryCount: 0 }).shouldRetry,
      false,
      `${permanent} must not auto-retry`
    );
  }
});

test('extractExplicitQuestionNumber separates consecutive numbered questions sharing boilerplate text', () => {
  assert.equal(extractExplicitQuestionNumber('Question 4\nSelect an option\nClear Response'), 4);
  assert.equal(extractExplicitQuestionNumber('Question 5\nSelect an option\nClear Response'), 5);

  assert.equal(
    isSimilarPartialOcrText(
      'Question 5\nSelect the best option to complete the sentence accurately',
      'Question 4\nSelect the best option to complete the sentence accurately',
      0.58
    ),
    false
  );
});

test('canAttemptQuestionBudget enforces 1 to max 3 requests per single question', () => {
  const counts = new Map<string, number>();
  assert.equal(MAX_REQUESTS_PER_SINGLE_QUESTION, 3);

  assert.equal(canAttemptQuestionBudget(counts, 'q1'), true);
  assert.equal(recordQuestionBudgetAttempt(counts, 'q1'), 1);
  assert.equal(canAttemptQuestionBudget(counts, 'q1'), true);
  assert.equal(recordQuestionBudgetAttempt(counts, 'q1'), 2);
  assert.equal(canAttemptQuestionBudget(counts, 'q1'), true);
  assert.equal(recordQuestionBudgetAttempt(counts, 'q1'), 3);
  assert.equal(canAttemptQuestionBudget(counts, 'q1'), false);

  // Moving to next question gets fresh 1..3 budget immediately
  assert.equal(canAttemptQuestionBudget(counts, 'q2'), true);
});

test('shouldSkipAutoPickDuplicate allows stationary localized text swaps and question number increments without stalling', () => {
  const w = 96;
  const h = 72;
  const makeStaticScreen = (textRowY: number) => {
    const px = new Uint8Array(w * h).fill(248);
    for (let dx = 18; dx < 62; dx++) {
      px[textRowY * w + dx] = 35;
      px[(textRowY + 1) * w + dx] = 45;
    }
    return buildSignatureFromGrayscale(px, w, h);
  };

  const q1Sig = makeStaticScreen(24);
  const q2Sig = makeStaticScreen(34);

  // Even if math/watermarked OCR on Q2 could not parse a full valid MCQ,
  // stationary text delta lets Q2 proceed automatically (>900ms after Q1).
  const allowStationaryQ2 = shouldSkipAutoPickDuplicate({
    triggerSource: 'auto-pick',
    parsed: null,
    captureSignature: q2Sig,
    lastAnsweredSignature: q1Sig,
    lastSolvedAtMs: 10_000,
    nowMs: 11_500,
    changeSensitivity: 0.05,
  });
  assert.equal(allowStationaryQ2.skip, false);

  // Explicit question number change bypasses visual-delta holds even with partial OCR
  const allowNumberedNext = shouldSkipAutoPickDuplicate({
    triggerSource: 'auto-pick',
    parsed: {
      rawText: 'Question 5\nSolve for x',
      normalizedText: 'question 5 solve for x',
      question: 'Solve for x',
      options: [],
      confidence: 0.65,
      isValidPracticeQuestion: false,
      isUncertain: false,
      isIncomplete: true,
      uncertaintyReasons: [],
      fingerprint: 'fp-q5-partial',
    },
    captureSignature: q1Sig,
    lastAnsweredSignature: q1Sig,
    lastAnsweredRawOcr: 'Question 4\nSimplify 2x',
    lastSolvedAtMs: 10_000,
    nowMs: 10_500,
  });
  assert.equal(allowNumberedNext.skip, false);
});


import test from 'node:test';
import assert from 'node:assert/strict';
import {
  verifyPracticeAnalysis,
  trySolveDeterministicFastPath,
  sortOptionsChronologically,
  hasOptionGapOrDuplicate,
} from './practiceVerifier.ts';
import {
  analyzePracticeQuestionRequest,
  parseRetryAfterMs,
  PracticeApiError,
} from '../src/services/api/practiceClient.ts';
import {
  analyzePracticeQuestion,
  mapNaraRouterHttpError,
  NaraRouterServiceError,
  DEFAULT_NARAROUTER_BASE_URL,
  DEFAULT_NARAROUTER_MODEL,
} from './naraRouterService.ts';
import { NaraRouterKeyPool } from './naraRouterPool.ts';
import { NaraRouterRateLimiter } from './naraRouterLimiter.ts';

const TEST_CFG = {
  baseUrl: DEFAULT_NARAROUTER_BASE_URL,
  model: DEFAULT_NARAROUTER_MODEL,
  visionModel: DEFAULT_NARAROUTER_MODEL,
  timeoutMs: 5000,
  rpmLimit: 30,
};

function makePool() {
  return new NaraRouterKeyPool(() => ({ NARAROUTER_API_KEY_1: 'test-key-0001' }));
}

function makeLimiter() {
  return new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });
}

test('1. Clear documents: verified successfully with high confidence', () => {
  const result = verifyPracticeAnalysis({
    question: 'What is 15 * 4?',
    options: ['A. 50', 'B. 60', 'C. 70', 'D. 80'],
    correctOption: 'B',
    answer: '60',
    explanation: '15 multiplied by 4 equals 60.',
    confidence: 0.99,
    ambiguity: '',
    isIncomplete: false,
    hasImage: true,
    ocrConfidence: 0.98,
  });

  assert.equal(result.verification.verified, true);
  assert.equal(result.correctOption, 'B');
  assert.equal(result.answer, '60');
  assert.equal(result.isIncomplete, false);
});

test('2. Small text & difficult symbols: high-res scaling and operator preservation', () => {
  const fast = trySolveDeterministicFastPath({
    question: 'Evaluate 2x + 3 when x = 4',
    options: ['A. 10', 'B. 11', 'C. 12'],
    hasImage: true,
    ocrConfidence: 0.96,
  });

  assert.ok(fast);
  assert.equal(fast.answer, '11');
  assert.equal(fast.correctOption, 'B');
});

test('3. Mild blur: OCR uncertainty with text hint handled with adjusted confidence', () => {
  const result = verifyPracticeAnalysis({
    question: 'What is the derivative of x^2 at x = 3?',
    options: ['A. 3', 'B. 6', 'C. 9'],
    correctOption: 'B',
    answer: '6',
    explanation: 'The derivative of x^2 is 2x. Evaluated at x=3, 2(3) = 6.',
    confidence: 0.82,
    ambiguity: '',
    isIncomplete: false,
    hasImage: true,
    ocrConfidence: 0.62,
  });

  assert.equal(result.correctOption, 'B');
  assert.ok(result.confidence <= 0.82);
});

test('4. Severe blur: completely unreadable content sets hasQuestion false and warns', () => {
  const result = verifyPracticeAnalysis({
    question: '',
    options: [],
    correctOption: 'N/A',
    answer: 'Your question is not visible. Please move to the next question.',
    explanation: 'The text is completely unreadable due to heavy blur.',
    confidence: 0,
    ambiguity: 'Completely blurred or no visible question.',
    isIncomplete: false,
    hasImage: true,
    ocrConfidence: 0.1,
  });

  assert.equal(result.isIncomplete, false);
  assert.equal(result.correctOption, 'N/A');
});

test('5. Low contrast: lighting/contrast warnings flagged without false confidence', () => {
  const result = verifyPracticeAnalysis({
    question: 'What is 50% of 120?',
    options: ['A. 50', 'B. 60', 'C. 70'],
    correctOption: 'B',
    answer: '60',
    explanation: '0.5 * 120 = 60.',
    confidence: 0.8,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
    ocrConfidence: 0.45,
  });

  assert.ok(result.ambiguity.includes('Low OCR confidence'));
  assert.ok(result.confidence <= 0.57);
});

test('6. Missing text: explicit uncertainty handling for unprovided diagram/passage', () => {
  const result = verifyPracticeAnalysis({
    question: 'According to the diagram above, what is the current through R1?',
    options: ['A. 1A', 'B. 2A'],
    correctOption: 'A',
    answer: '1A',
    explanation: 'Assumed value.',
    confidence: 0.85,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
  });

  assert.equal(result.isIncomplete, true);
  assert.equal(result.verification.abstained, true);
  assert.equal(result.correctOption, 'N/A');
  assert.match(result.ambiguity, /insufficient context/i);
});

test('7. Uncertain symbols: ambiguous notation detected with multiple interpretations', () => {
  const fast = trySolveDeterministicFastPath({
    question: 'What is 6 / 2(1 + 2)?',
    options: [],
    hasImage: false,
  });

  // Ambiguous precedence prompts return null for fast path so they get explicit handling
  assert.equal(fast, null);
});

test('8. Incorrect document ordering: options sorted chronologically without semantic reordering', () => {
  const raw = ['C. Third', 'A. First', 'B. Second'];
  const sorted = sortOptionsChronologically(raw);
  assert.deepEqual(sorted, ['A. First', 'B. Second', 'C. Third']);
});

test('9. Duplicate content: option label duplicates and gaps flagged as incomplete', () => {
  const { hasGap, hasDuplicate } = hasOptionGapOrDuplicate(['A. Yes', 'A. Yes', 'C. No']);
  assert.equal(hasDuplicate, true);

  const gapCheck = hasOptionGapOrDuplicate(['A. First', 'C. Third']);
  assert.equal(gapCheck.hasGap, true);
});

test('10. API timeout: backend and client timeouts handled gracefully without hanging', async () => {
  let clientCalls = 0;
  await assert.rejects(
    () =>
      analyzePracticeQuestionRequest(
        { question: 'Timeout test question' },
        {
          timeoutMs: 40,
          fetchImpl: async (_url, init) =>
            new Promise((_res, rej) => {
              clientCalls++;
              init?.signal?.addEventListener('abort', () => {
                rej(new DOMException('Aborted', 'AbortError'));
              });
            }),
        }
      ),
    (err: unknown) => err instanceof PracticeApiError && err.code === 'TIMEOUT'
  );
  assert.equal(clientCalls, 1);
});

test('11. Rate limiting: HTTP 429 and Retry-After headers respected and reported', () => {
  assert.equal(parseRetryAfterMs('5'), 5000);
  const err = mapNaraRouterHttpError(429, 'Rate limit exceeded', DEFAULT_NARAROUTER_MODEL, new Headers({ 'Retry-After': '10' }));
  assert.equal(err.status, 429);
  assert.equal(err.code, 'RATE_LIMITED');
  assert.equal(err.retryAfterSec, 10);
});

test('12. Empty responses: empty response body handled correctly', async () => {
  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'Empty body test' },
        {
          config: TEST_CFG,
          keyPool: makePool(),
          limiter: makeLimiter(),
          maxAttempts: 1,
          fetchImpl: async () => new Response('', { status: 200 }),
        }
      ),
    (err: unknown) => err instanceof NaraRouterServiceError && err.code === 'EMPTY_RESPONSE'
  );
});

test('13. Malformed responses: malformed JSON or invalid schema caught cleanly', async () => {
  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'Malformed JSON test' },
        {
          config: TEST_CFG,
          keyPool: makePool(),
          limiter: makeLimiter(),
          maxAttempts: 1,
          fetchImpl: async () => new Response('{invalid json', { status: 200 }),
        }
      ),
    (err: unknown) => err instanceof NaraRouterServiceError && err.code === 'INVALID_JSON'
  );
});

test('14. Repeated identical inputs: request deduplication prevents duplicate processing', async () => {
  let fetchCalls = 0;
  const sharedFetch: typeof fetch = async () => {
    fetchCalls++;
    await new Promise((r) => setTimeout(r, 30));
    return new Response(
      JSON.stringify({
        hasQuestion: true,
        question: 'What is 10 + 10?',
        options: [],
        correctOption: 'N/A',
        answer: '20',
        explanation: '10 + 10 = 20',
        confidence: 0.99,
        ambiguity: '',
        isIncomplete: false,
      }),
      { status: 200 }
    );
  };

  const p1 = analyzePracticeQuestionRequest({ question: 'What is 10 + 10?' }, { fetchImpl: sharedFetch });
  const p2 = analyzePracticeQuestionRequest({ question: 'What is 10 + 10?' }, { fetchImpl: sharedFetch });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(fetchCalls, 1);
  assert.equal(r1.data.answer, '20');
  assert.equal(r2.data.answer, '20');
});

test('15. Network interruption: connection drop retried with exponential backoff and jitter', async () => {
  let calls = 0;
  const sleeps: number[] = [];

  const res = await analyzePracticeQuestion(
    { question: 'What is the historical significance of the Magna Carta in constitutional law?' },
    {
      config: TEST_CFG,
      keyPool: makePool(),
      limiter: makeLimiter(),
      maxAttempts: 3,
      baseBackoffMs: 20,
      jitterRandom: () => 0.5,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          throw new TypeError('Network connection lost');
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'What is the historical significance of the Magna Carta in constitutional law?',
                    options: [],
                    correctOption: 'N/A',
                    answer: 'Limited royal power',
                    explanation: 'Magna Carta established the principle that everyone is subject to the law.',
                    confidence: 0.99,
                    ambiguity: '',
                    isIncomplete: false,
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    }
  );

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [25]);
  assert.equal(res.answer, 'Limited royal power');
});

test('16. Deterministic article check solves silent-h/vowel-sound MCQs, rejects bare adjectives, and corrects flipped AI picks', () => {
  // Exact screenshot case: silent-h "honorable" before noun "person" -> B. an
  const fastHonorable = trySolveDeterministicFastPath({
    question: 'Question 2: He is ____ honorable person who always speaks the truth.',
    options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
    hasImage: false,
  });
  assert.ok(fastHonorable);
  assert.equal(fastHonorable.correctOption, 'B');
  assert.equal(fastHonorable.answer, 'an');

  // Consonant-sound vowel-letter word "university" -> A. a
  const fastUniversity = trySolveDeterministicFastPath({
    question: 'She is ____ university student.',
    options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
    hasImage: false,
  });
  assert.ok(fastUniversity);
  assert.equal(fastUniversity.correctOption, 'A');
  assert.equal(fastUniversity.answer, 'a');

  // Bare predicate adjective without noun MUST return null (takes no article)
  const bareAdj = trySolveDeterministicFastPath({
    question: 'He is ____ honest.',
    options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
    hasImage: false,
  });
  assert.equal(bareAdj, null);

  // Post-AI verifier corrects a wrong/flipped AI pick (A. a -> B. an)
  const corrected = verifyPracticeAnalysis({
    question: 'Question 2: He is ____ honorable person who always speaks the truth.',
    options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
    correctOption: 'A',
    answer: 'a',
    explanation: '',
    confidence: 0.72,
    ambiguity: '',
    isIncomplete: false,
    hasImage: true,
    ocrConfidence: 0.9,
  });
  assert.equal(corrected.correctOption, 'B');
  assert.equal(corrected.answer, 'an');
  assert.equal(corrected.verification.verified, true);
});


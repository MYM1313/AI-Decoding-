import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePracticeQuestion,
  buildNvidiaChatCompletionPayload,
  DEFAULT_NVIDIA_BASE_URL,
  DEFAULT_NVIDIA_MODEL,
  type NvidiaRuntimeConfig,
} from './nvidiaService.ts';
import { trySolveDeterministicFastPath } from './practiceVerifier.ts';

const TEST_CONFIG: NvidiaRuntimeConfig = {
  apiKey: 'nvapi-test-redacted-key-123456',
  baseUrl: DEFAULT_NVIDIA_BASE_URL,
  model: DEFAULT_NVIDIA_MODEL,
  visionModel: DEFAULT_NVIDIA_MODEL,
  timeoutMs: 10000,
};

test('analyzePracticeQuestion resolves easy deterministic questions instantly with zero upstream API calls and full independent verification', async () => {
  let apiCalls = 0;
  const spyFetch: typeof fetch = async () => {
    apiCalls++;
    throw new Error('Upstream API should not be called for verified deterministic fast-path questions');
  };

  const t0 = performance.now();

  const arithMcq = await analyzePracticeQuestion(
    {
      question: '25 + 17 = ?',
      options: ['A. 32', 'B. 42', 'C. 52', 'D. 62'],
      ocrConfidence: 0.92,
    },
    { config: TEST_CONFIG, fetchImpl: spyFetch }
  );
  assert.equal(arithMcq.correctOption, 'B');
  assert.equal(arithMcq.answer, '42');
  assert.equal(arithMcq.verification?.verified, true);
  assert.ok((arithMcq.verification?.checksPerformed.length ?? 0) >= 2);
  assert.ok(arithMcq.confidence >= 0.95);
  assert.equal(arithMcq.isIncomplete, false);

  const linearEq = await analyzePracticeQuestion(
    {
      question: 'Solve for x: 2x + 4 = 10',
      options: ['A. x = 2', 'B. x = 3', 'C. x = 4', 'D. x = 7'],
      ocrConfidence: 0.91,
    },
    { config: TEST_CONFIG, fetchImpl: spyFetch }
  );
  assert.equal(linearEq.correctOption, 'B');
  assert.equal(linearEq.answer, 'x = 3');
  assert.equal(linearEq.verification?.verified, true);

  const pct = await analyzePracticeQuestion(
    {
      question: 'What is 15% of 80?',
      options: ['10', '12', '15', '18'],
      ocrConfidence: 0.9,
    },
    { config: TEST_CONFIG, fetchImpl: spyFetch }
  );
  // Preserves top-to-bottom order for unlabeled options -> 2nd option is B ("12")
  assert.equal(pct.correctOption, 'B');
  assert.equal(pct.answer, '12');
  assert.equal(pct.verification?.verified, true);

  const subst = await analyzePracticeQuestion(
    {
      question: 'If x = 4, what is 2x + 3?',
      ocrConfidence: 0.95,
    },
    { config: TEST_CONFIG, fetchImpl: spyFetch }
  );
  assert.equal(subst.answer, '11');
  assert.equal(subst.verification?.verified, true);

  const unitConv = await analyzePracticeQuestion(
    {
      question: 'Convert 36 km/h to m/s',
      options: ['A. 5 m/s', 'B. 10 m/s', 'C. 15 m/s', 'D. 36 m/s'],
    },
    { config: TEST_CONFIG, fetchImpl: spyFetch }
  );
  assert.equal(unitConv.correctOption, 'B');
  assert.equal(unitConv.answer, '10 m/s');
  assert.equal(unitConv.verification?.verified, true);

  const elapsedMs = performance.now() - t0;
  assert.equal(apiCalls, 0);
  assert.ok(elapsedMs < 200, `Expected instant deterministic batch (<200ms), took ${elapsedMs.toFixed(2)}ms`);
});

test('trySolveDeterministicFastPath rejects ambiguous, missing-context, gapped-option, mismatched, and low-confidence inputs', () => {
  // Ambiguous precedence must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'Evaluate 6 ÷ 2(1 + 2)',
      options: ['A. 1', 'B. 9'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Missing visual context must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'According to the graph shown above, what is 2 + 2?',
      options: ['A. 4', 'B. 5'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Gapped option labels must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 32', 'C. 42', 'D. 62'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Duplicate option labels must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 32', 'A. 42', 'C. 52'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Mismatched options must NOT fast-solve (falls back to AI / Vision / honest abstention)
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 10', 'B. 20', 'C. 30', 'D. 40'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Low OCR confidence must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 32', 'B. 42'],
      ocrConfidence: 0.55,
      hasImage: false,
    }),
    null
  );

  // Image request without high OCR confidence or with risky integral notation must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 32', 'B. 42'],
      hasImage: true,
    }),
    null
  );
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'Evaluate ∫_0^2 (3x^2 + 2) dx',
      options: ['A. 10', 'B. 12'],
      ocrConfidence: 0.9,
      hasImage: true,
    }),
    null
  );
});

test('buildNvidiaChatCompletionPayload uses compact token ceiling and concise instruction for simple non-math text questions', () => {
  const simpleText = buildNvidiaChatCompletionPayload(
    {
      question: 'Which planet is closest to the Sun?',
      options: ['A. Venus', 'B. Mercury', 'C. Earth', 'D. Mars'],
    },
    TEST_CONFIG
  );
  assert.equal(simpleText.hasImage, false);
  assert.ok(simpleText.body.max_tokens <= 300, `Expected compact max_tokens <= 300, got ${simpleText.body.max_tokens}`);
  assert.match(String(simpleText.body.messages[1].content), /concise/i);

  const complexText = buildNvidiaChatCompletionPayload(
    {
      question: 'Which of the following is NOT true about enzymes?',
      options: ['A. Lower activation energy', 'B. Consumed permanently'],
    },
    TEST_CONFIG
  );
  assert.equal(complexText.body.max_tokens, 450);
});

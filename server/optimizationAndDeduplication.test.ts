import assert from 'node:assert/strict';
import test from 'node:test';
import { executeAnalyzePracticeRequest } from './practiceHandler.ts';
import { PracticeRequestLockManager } from './requestLock.ts';
import {
  analyzePracticeQuestion,
  buildNaraRouterChatPayload,
  DEFAULT_NARAROUTER_BASE_URL,
  DEFAULT_NARAROUTER_MODEL,
  NaraRouterServiceError,
  type NaraRouterRuntimeConfig,
} from './naraRouterService.ts';
import { NaraRouterKeyPool } from './naraRouterPool.ts';
import { NaraRouterRateLimiter } from './naraRouterLimiter.ts';
import {
  analyzePracticeQuestionRequest,
  PracticeApiError,
} from '../src/services/api/practiceClient.ts';
import {
  inspectDecodedImageDimensions,
  validateImageScanReadiness,
  validatePracticeTextSubmission,
} from '../src/utils/questionValidation.ts';
import type { ParsedMcqQuestion } from '../src/types/study.ts';

const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const TEST_CONFIG: NaraRouterRuntimeConfig = {
  baseUrl: DEFAULT_NARAROUTER_BASE_URL,
  model: DEFAULT_NARAROUTER_MODEL,
  visionModel: DEFAULT_NARAROUTER_MODEL,
  timeoutMs: 8000,
  rpmLimit: 30,
};

function makePool() {
  return new NaraRouterKeyPool(() => ({
    NARAROUTER_API_KEY_1: 'sk-test-opt-key-1111',
  }));
}

function makeParsedStub(overrides: Partial<ParsedMcqQuestion>): ParsedMcqQuestion {
  return {
    rawText: '',
    normalizedText: '',
    question: '',
    options: [],
    confidence: 0,
    isValidPracticeQuestion: false,
    isUncertain: false,
    isIncomplete: false,
    uncertaintyReasons: [],
    fingerprint: '',
    ...overrides,
  };
}

test('Case 1: Empty, whitespace, punctuation, repeated noise, and UI-chrome submissions trigger 0 AI requests', async () => {
  const lockManager = new PracticeRequestLockManager();
  let analyzerCalls = 0;

  const badInputs = [
    '',
    '    \n\t   ',
    '......',
    '????!!',
    'aaaaaa',
    '123456',
    'hello',
    'Page 1 of 4',
    '10:45 AM\nWi-Fi',
  ];

  for (const q of badInputs) {
    const res = await executeAnalyzePracticeRequest(
      { question: q },
      undefined,
      undefined,
      {
        lockManager,
        analyzerFn: async () => {
          analyzerCalls++;
          throw new Error('Should never invoke analyzer for invalid submission');
        },
      }
    );
    assert.equal(res.status, 400, `Expected HTTP 400 for "${q}"`);

    let clientFetchCalls = 0;
    await assert.rejects(
      () =>
        analyzePracticeQuestionRequest(
          { question: q },
          {
            fetchImpl: async () => {
              clientFetchCalls++;
              throw new Error('Client should never fetch for invalid submission');
            },
          }
        ),
      (err: unknown) => err instanceof PracticeApiError && err.code === 'BAD_REQUEST'
    );
    assert.equal(clientFetchCalls, 0);
  }

  assert.equal(analyzerCalls, 0);
  assert.equal(validatePracticeTextSubmission({ question: '   ' }).valid, false);
});

test('Case 2: Images without readable question (blank, dark, blurry, tiny PNG, textless photo) trigger 0 AI requests', async () => {
  const blankCheck = validateImageScanReadiness({
    isBlankFrame: true,
    visibilityStatus: 'blank',
    mode: 'smart-hybrid',
    parsed: null,
    triggerSource: 'auto-pick',
  });
  assert.equal(blankCheck.ready, false);
  assert.equal(blankCheck.code, 'BLANK_IMAGE');

  const blurryCheck = validateImageScanReadiness({
    isBlankFrame: false,
    visibilityStatus: 'fog-or-severe-blur',
    mode: 'smart-hybrid',
    parsed: null,
    triggerSource: 'upload',
  });
  assert.equal(blurryCheck.ready, false);
  assert.equal(blurryCheck.code, 'BLURRY_IMAGE');

  const textlessPhotoCheck = validateImageScanReadiness({
    isBlankFrame: false,
    visibilityStatus: 'clear',
    mode: 'smart-hybrid',
    parsed: makeParsedStub({
      rawText: '~~~ . .',
      confidence: 0.12,
      isValidPracticeQuestion: false,
    }),
    triggerSource: 'upload',
  });
  assert.equal(textlessPhotoCheck.ready, false);
  assert.equal(textlessPhotoCheck.code, 'NO_READABLE_QUESTION');

  // Verify real diagram/question partial OCR still passes readiness when meaningful text exists
  const validPartialDiagram = validateImageScanReadiness({
    isBlankFrame: false,
    visibilityStatus: 'clear',
    mode: 'smart-hybrid',
    parsed: makeParsedStub({
      rawText: 'Find angle x in triangle ABC\nA) 30 B) 45',
      confidence: 0.42,
      isValidPracticeQuestion: false,
    }),
    triggerSource: 'upload',
  });
  assert.equal(validPartialDiagram.ready, true);

  // Server & client reject tiny 1x1 blank PNG with 0 AI calls
  assert.equal(inspectDecodedImageDimensions(ONE_BY_ONE_PNG_BASE64, 'image/png').valid, false);

  const lockManager = new PracticeRequestLockManager();
  let analyzerCalls = 0;
  const serverOutcome = await executeAnalyzePracticeRequest(
    { imageBase64: ONE_BY_ONE_PNG_BASE64, mimeType: 'image/png' },
    undefined,
    undefined,
    {
      lockManager,
      analyzerFn: async () => {
        analyzerCalls++;
        throw new Error('Should never call analyzer on 1x1 blank PNG');
      },
    }
  );
  assert.equal(serverOutcome.status, 400);
  assert.equal(analyzerCalls, 0);
});

test('Case 3, 4 & 5: Valid question calls AI once, repeat reuses cached result (0 calls), and new question triggers 1 new AI call', async () => {
  const lockManager = new PracticeRequestLockManager();
  let analyzerCalls = 0;

  const mockAnalyzer = async (payload: { question?: string; options?: string[] }) => {
    analyzerCalls++;
    const isGold = /gold/i.test(payload.question ?? '');
    return {
      hasQuestion: true as const,
      question: payload.question || '',
      options: payload.options ?? [],
      correctOption: isGold ? 'B' : 'C',
      answer: isGold ? 'Au' : 'Mars',
      explanation: '',
      confidence: 0.99,
      ambiguity: '',
      isIncomplete: false,
      provider: 'nararouter' as const,
      apiKeyId: 'api-1',
      apiKeyLabel: 'api 1',
      modelUsed: DEFAULT_NARAROUTER_MODEL,
      usage: { promptTokens: 210, completionTokens: 48, totalTokens: 258 },
    };
  };

  // Case 3: Valid practice question -> exactly 1 AI request
  const first = await executeAnalyzePracticeRequest(
    {
      question: 'What is the chemical symbol for gold?',
      options: ['A. Ag', 'B. Au', 'C. Fe', 'D. Pb'],
    },
    undefined,
    undefined,
    { lockManager, analyzerFn: mockAnalyzer }
  );
  assert.equal(first.status, 200);
  assert.equal(analyzerCalls, 1);
  assert.equal(first.headers?.['X-Request-Deduplicated'], 'false');

  // Case 4: Same question submitted again (with numbering/spacing variation) -> reuses saved result
  const repeat = await executeAnalyzePracticeRequest(
    {
      question: 'Q5.   What is the chemical symbol for gold?  ',
      options: ['A) Ag', 'B) Au', 'C) Fe', 'D) Pb'],
    },
    undefined,
    undefined,
    { lockManager, analyzerFn: mockAnalyzer }
  );
  assert.equal(repeat.status, 200);
  assert.equal(analyzerCalls, 1);
  assert.equal(repeat.headers?.['X-Request-Deduplicated'], 'true');
  assert.equal(repeat.headers?.['X-Request-Lock-Role'], 'cache-hit');

  // Case 5: Genuinely new question -> 1 new AI request
  const secondQuestion = await executeAnalyzePracticeRequest(
    {
      question: 'Which planet is known as the Red Planet?',
      options: ['A. Venus', 'B. Jupiter', 'C. Mars', 'D. Saturn'],
    },
    undefined,
    undefined,
    { lockManager, analyzerFn: mockAnalyzer }
  );
  assert.equal(secondQuestion.status, 200);
  assert.equal(analyzerCalls, 2);
  assert.equal(secondQuestion.headers?.['X-Request-Deduplicated'], 'false');
});

test('Case 6: Multiple repeated concurrent clicks coalesce to 1 upstream request on client and server', async () => {
  let serverFetchCount = 0;
  const payloads = Array.from({ length: 5 }, () => ({
    question: 'Which gas do plants absorb during photosynthesis?',
    options: ['A. Nitrogen', 'B. Oxygen', 'C. Carbon dioxide', 'D. Argon'],
  }));

  const clientResults = await Promise.all(
    payloads.map((p) =>
      analyzePracticeQuestionRequest(p, {
        fetchImpl: async () => {
          serverFetchCount++;
          await new Promise((r) => setTimeout(r, 30));
          return new Response(
            JSON.stringify({
              hasQuestion: true,
              question: p.question,
              options: p.options,
              correctOption: 'C',
              answer: 'Carbon dioxide',
              explanation: '',
              confidence: 0.98,
              ambiguity: '',
              isIncomplete: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        },
      })
    )
  );

  assert.equal(serverFetchCount, 1);
  assert.equal(clientResults.length, 5);
  assert.ok(clientResults.every((r) => r.data.correctOption === 'C'));

  // Server-side concurrent deduplication check
  const lockManager = new PracticeRequestLockManager();
  let backendExecutions = 0;
  const serverResults = await Promise.all(
    payloads.map((p) =>
      executeAnalyzePracticeRequest(p, undefined, undefined, {
        lockManager,
        analyzerFn: async () => {
          backendExecutions++;
          await new Promise((r) => setTimeout(r, 25));
          return {
            hasQuestion: true as const,
            question: p.question,
            options: p.options,
            correctOption: 'C',
            answer: 'Carbon dioxide',
            explanation: '',
            confidence: 0.98,
            ambiguity: '',
            isIncomplete: false,
          };
        },
      })
    )
  );
  assert.equal(backendExecutions, 1);
  assert.equal(serverResults.filter((r) => r.headers?.['X-Request-Lock-Role'] === 'leader').length, 1);
  assert.equal(serverResults.filter((r) => r.headers?.['X-Request-Lock-Role'] === 'coalesced').length, 4);
});

test('Case 7: Network failure uses bounded retries without repeated billing on non-retryable upstream errors', async () => {
  const pool = makePool();
  const limiter = new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });
  let connectionAttempts = 0;

  // Bounded retry when TCP/network drop happens before any response (0 upstream tokens billed)
  const recovered = await analyzePracticeQuestion(
    {
      question: 'Who painted the Mona Lisa?',
      options: ['A. Michelangelo', 'B. Leonardo da Vinci', 'C. Raphael', 'D. Donatello'],
    },
    {
      config: TEST_CONFIG,
      keyPool: pool,
      limiter,
      maxAttempts: 2,
      baseBackoffMs: 1,
      sleepImpl: async () => undefined,
      suppressFailureLog: true,
      fetchImpl: async () => {
        connectionAttempts++;
        if (connectionAttempts === 1) {
          throw new TypeError('fetch failed');
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'Who painted the Mona Lisa?',
                    options: [
                      'A. Michelangelo',
                      'B. Leonardo da Vinci',
                      'C. Raphael',
                      'D. Donatello',
                    ],
                    correctOption: 'B',
                    answer: 'Leonardo da Vinci',
                    confidence: 0.99,
                    ambiguity: '',
                    isIncomplete: false,
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 185, completion_tokens: 46, total_tokens: 231 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    }
  );
  assert.equal(connectionAttempts, 2);
  assert.equal(recovered.correctOption, 'B');
  assert.equal(recovered.explanation, '');

  // Persistent network outage stops cleanly at bounded retry limit (maxAttempts=2 across primary+fallback)
  let persistentAttempts = 0;
  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'Which continent is the Sahara Desert located in?' },
        {
          config: { ...TEST_CONFIG, fallbackModel: undefined },
          keyPool: makePool(),
          limiter: new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 }),
          maxAttempts: 2,
          baseBackoffMs: 1,
          sleepImpl: async () => undefined,
          suppressFailureLog: true,
          fetchImpl: async () => {
            persistentAttempts++;
            throw new TypeError('ECONNRESET');
          },
        }
      ),
    (err: unknown) => err instanceof NaraRouterServiceError && err.code === 'NETWORK_ERROR'
  );
  assert.equal(persistentAttempts, 2);
});

test('Prompt optimization omits explanation generation and avoids conversation history', () => {
  const payload = buildNaraRouterChatPayload(
    {
      question: 'What is the chemical symbol for gold?',
      options: ['A. Ag', 'B. Au', 'C. Fe', 'D. Pb'],
      recognizedText: 'What is the chemical symbol for gold?\nA. Ag\nB. Au\nC. Fe\nD. Pb',
    },
    TEST_CONFIG
  );

  assert.equal(payload.body.messages.length, 2);
  assert.equal(payload.body.messages[0].role, 'system');
  assert.equal(payload.body.messages[1].role, 'user');
  const userText = String(payload.body.messages[1].content);
  assert.doesNotMatch(userText, /\bOCR:\b/);
  assert.ok(userText.length < 120, `Expected compact user message, got ${userText.length} chars`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePracticeQuestion,
  buildNvidiaChatCompletionPayload,
  DEFAULT_NVIDIA_BASE_URL,
  DEFAULT_NVIDIA_MODEL,
  getBackendTotalBudgetMs,
  getNvidiaConfig,
  isNvidiaConfigured,
  mapNvidiaHttpError,
  NvidiaServiceError,
  parseNvidiaAnalyzeResponse,
  sanitizeUpstreamMessage,
  trySalvageTruncatedJson,
  type NvidiaRuntimeConfig,
} from './nvidiaService.ts';
import { executeAnalyzePracticeRequest } from './practiceHandler.ts';

const TEST_CONFIG: NvidiaRuntimeConfig = {
  apiKey: 'nvapi-test-redacted-key-123456',
  baseUrl: DEFAULT_NVIDIA_BASE_URL,
  model: DEFAULT_NVIDIA_MODEL,
  visionModel: DEFAULT_NVIDIA_MODEL,
  timeoutMs: 10000,
};

test('getNvidiaConfig validates API key and reads base URL and model overrides', () => {
  assert.equal(isNvidiaConfigured({}), false);
  assert.equal(isNvidiaConfigured({ NVIDIA_API_KEY: 'YOUR_NVIDIA_API_KEY' }), false);
  assert.equal(isNvidiaConfigured({ NVIDIA_API_KEY: 'nvapi-valid-key' }), true);

  assert.throws(
    () => getNvidiaConfig({}, { requireApiKey: true }),
    (err: unknown) => err instanceof NvidiaServiceError && err.code === 'API_KEY_MISSING'
  );

  const cfg = getNvidiaConfig(
    {
      NVIDIA_API_KEY: 'nvapi-valid-key',
      NVIDIA_API_BASE_URL: 'https://integrate.api.nvidia.com/v1/',
      NVIDIA_MODEL: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      NVIDIA_VISION_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    },
    { requireApiKey: true }
  );
  assert.equal(cfg.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.equal(cfg.model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
  assert.equal(cfg.visionModel, 'nvidia/nemotron-3.5-super-vl-120b-a12b');

  const urlMisconfig = getNvidiaConfig({
    NVIDIA_API_KEY: 'nvapi-valid-key',
    NVIDIA_API_BASE_URL: 'https://integrate.api.nvidia.com/v1/chat/completions/',
    NVIDIA_MODEL: 'https://integrate.api.nvidia.com/v1/chat/completions',
  });
  assert.equal(urlMisconfig.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.equal(urlMisconfig.model, DEFAULT_NVIDIA_MODEL);
});

test('sanitizeUpstreamMessage redacts nvapi keys and Bearer tokens', () => {
  const sanitized = sanitizeUpstreamMessage(
    'Failed auth with Bearer nvapi-DummyTestKeyForSanitizationCheck123 and ?api_key=secret123'
  );
  assert.equal(sanitized.includes('nvapi-DummyTestKey'), false);
  assert.equal(sanitized.includes('secret123'), false);
  assert.match(sanitized, /\[REDACTED\]/);
});

test('buildNvidiaChatCompletionPayload builds text and multimodal image_url payloads', () => {
  const textReq = buildNvidiaChatCompletionPayload(
    {
      question: 'What is 2 + 2?',
      options: ['A. 3', 'B. 4'],
      maxOutputTokens: 350,
    },
    TEST_CONFIG
  );
  assert.equal(textReq.hasImage, false);
  assert.equal(textReq.body.model, DEFAULT_NVIDIA_MODEL);
  assert.equal(textReq.body.max_tokens, 350);
  assert.deepEqual(textReq.body.response_format, { type: 'json_object' });
  assert.deepEqual(textReq.body.chat_template_kwargs, { enable_thinking: false });

  const visionReq = buildNvidiaChatCompletionPayload(
    {
      imageBase64: 'AAAA',
      mimeType: 'image/jpeg',
      question: 'OCR hint',
    },
    TEST_CONFIG
  );
  assert.equal(visionReq.hasImage, true);
  assert.equal(Array.isArray(visionReq.body.messages[1].content), true);
  const contents = visionReq.body.messages[1].content as Array<{ type: string }>;
  assert.equal(contents[0].type, 'text');
  assert.equal(contents[1].type, 'image_url');
});

test('parseNvidiaAnalyzeResponse normalizes percentage confidence, "none" ambiguity, and fenced JSON', () => {
  const parsed = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content:
              '```json\n{"hasQuestion":true,"question":"Capital of France?","options":["A. Berlin","B. Paris"],"correctOption":"B","answer":"Paris","explanation":"Paris is the capital of France.","confidence":98,"ambiguity":"none","isIncomplete":false}\n```',
          },
        },
      ],
    },
    { question: 'Capital of France?', options: ['A. Berlin', 'B. Paris'] },
    false
  );

  assert.equal(parsed.hasQuestion, true);
  assert.equal(parsed.correctOption, 'B');
  assert.equal(parsed.answer, 'Paris');
  assert.equal(parsed.confidence, 0.98);
  assert.equal(parsed.ambiguity, '');
  assert.equal(parsed.isIncomplete, false);
});

test('parseNvidiaAnalyzeResponse caps confidence for incomplete/blurry scans and gives next-question message when unreadable', () => {
  const partial = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: 'If 2x + ? = 10 and x = 3, find ?',
              options: ['A. 2', 'B. 4', 'C. 6'],
              correctOption: 'B',
              answer: '4 (probable value)',
              explanation: 'Incomplete or blurry question — possible calculated answer: 2(3) + 4 = 10.',
              confidence: 0.92,
              ambiguity: '',
              isIncomplete: true,
            }),
          },
        },
      ],
    },
    { question: 'If 2x + ? = 10 and x = 3' },
    true
  );

  assert.equal(partial.hasQuestion, true);
  assert.equal(partial.isIncomplete, true);
  assert.ok(partial.confidence <= 0.55);
  assert.ok(partial.ambiguity.length > 0);

  const unreadable = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: false,
              question: '',
              options: [],
              correctOption: 'N/A',
              answer: '',
              explanation: '',
              confidence: 0,
              ambiguity: '',
              isIncomplete: false,
            }),
          },
        },
      ],
    },
    {},
    true
  );

  assert.equal(unreadable.hasQuestion, false);
  assert.match(unreadable.answer, /not visible/i);
  assert.match(unreadable.answer, /next question/i);
  assert.ok(unreadable.ambiguity.length > 0);
});

test('parseNvidiaAnalyzeResponse detects empty, truncated, and malformed responses', () => {
  assert.throws(
    () =>
      parseNvidiaAnalyzeResponse(
        { choices: [{ finish_reason: 'length', message: { content: null } }] },
        { question: 'Test question?' },
        false
      ),
    (err: unknown) => err instanceof NvidiaServiceError && err.code === 'TRUNCATED_RESPONSE'
  );

  assert.throws(
    () =>
      parseNvidiaAnalyzeResponse(
        { choices: [{ finish_reason: 'stop', message: { content: '' } }] },
        { question: 'Test question?' },
        false
      ),
    (err: unknown) => err instanceof NvidiaServiceError && err.code === 'EMPTY_RESPONSE'
  );

  assert.throws(
    () =>
      parseNvidiaAnalyzeResponse(
        { choices: [{ finish_reason: 'stop', message: { content: '{not json' } }] },
        { question: 'Test question?' },
        false
      ),
    (err: unknown) => err instanceof NvidiaServiceError && err.code === 'INVALID_JSON'
  );
});

test('mapNvidiaHttpError maps 401, 403, 404, 429, 5xx accurately without leaking secrets', () => {
  const e401 = mapNvidiaHttpError(401, 'Invalid token nvapi-secret1234567890', DEFAULT_NVIDIA_MODEL);
  assert.equal(e401.status, 401);
  assert.equal(e401.code, 'UNAUTHORIZED');

  const e403 = mapNvidiaHttpError(403, 'Forbidden', DEFAULT_NVIDIA_MODEL);
  assert.equal(e403.status, 403);
  assert.equal(e403.code, 'PERMISSION_DENIED');

  const e404 = mapNvidiaHttpError(404, 'Not found', DEFAULT_NVIDIA_MODEL);
  assert.equal(e404.status, 502);
  assert.equal(e404.code, 'MODEL_NOT_FOUND');

  const e429 = mapNvidiaHttpError(
    429,
    'Rate limited',
    DEFAULT_NVIDIA_MODEL,
    new Headers({ 'Retry-After': '3' })
  );
  assert.equal(e429.status, 429);
  assert.equal(e429.code, 'RATE_LIMITED');
  assert.equal(e429.retryAfterSec, 3);
});

test('analyzePracticeQuestion retries boundedly on 429/5xx and succeeds on subsequent attempt', async () => {
  let calls = 0;
  const result = await analyzePracticeQuestion(
    { question: 'What is H2O?', options: ['A. Water', 'B. Oxygen'] },
    {
      config: TEST_CONFIG,
      maxAttempts: 3,
      baseBackoffMs: 1,
      sleepImpl: async () => undefined,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { message: 'Too many requests' } }), {
            status: 429,
            headers: { 'Retry-After': '1' },
          });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'What is H2O?',
                    options: ['A. Water', 'B. Oxygen'],
                    correctOption: 'A',
                    answer: 'Water',
                    explanation: 'H2O is the chemical formula for water.',
                    confidence: 0.99,
                    ambiguity: '',
                    isIncomplete: false,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    }
  );

  assert.equal(calls, 2);
  assert.equal(result.correctOption, 'A');
  assert.equal(result.answer, 'Water');
});

test('analyzePracticeQuestion does not retry permanent 401 errors', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'What is H2O?' },
        {
          config: TEST_CONFIG,
          maxAttempts: 3,
          baseBackoffMs: 1,
          sleepImpl: async () => undefined,
          fetchImpl: async () => {
            calls++;
            return new Response('Unauthorized', { status: 401 });
          },
        }
      ),
    (err: unknown) => err instanceof NvidiaServiceError && err.status === 401
  );
  assert.equal(calls, 1);
});

test('analyzePracticeQuestion respects long Retry-After (>5s) without spinning', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'What is H2O?' },
        {
          config: TEST_CONFIG,
          maxAttempts: 3,
          baseBackoffMs: 1,
          sleepImpl: async () => undefined,
          fetchImpl: async () => {
            calls++;
            return new Response('Rate limit', {
              status: 429,
              headers: { 'Retry-After': '20' },
            });
          },
        }
      ),
    (err: unknown) =>
      err instanceof NvidiaServiceError && err.status === 429 && err.retryAfterSec === 20
  );
  assert.equal(calls, 1);
});

test('parseNvidiaAnalyzeResponse normalizes multi-question items arrays and allocates sufficient token budget', () => {
  const multiReq = buildNvidiaChatCompletionPayload(
    {
      question: 'Q1. What is 2+2?\n\nQ2. What is 3*3?',
      options: ['[Q1] A. 3', '[Q1] B. 4', '[Q2] A. 6', '[Q2] B. 9'],
      maxOutputTokens: 420,
    },
    TEST_CONFIG
  );
  assert.ok(multiReq.body.max_tokens >= 740);

  const parsedMulti = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: '',
              options: [],
              correctOption: 'N/A',
              answer: '',
              explanation: '',
              confidence: 0.94,
              ambiguity: '',
              isIncomplete: false,
              items: [
                {
                  question: 'What is 2 + 2?',
                  options: ['A. 3', 'B. 4'],
                  correctOption: 'B',
                  answer: '4',
                  explanation: '2 plus 2 equals 4.',
                },
                {
                  question: 'What is 3 * 3?',
                  options: ['A. 6', 'B. 9'],
                  correctOption: 'B',
                  answer: '9',
                  explanation: '3 multiplied by 3 equals 9.',
                },
              ],
            }),
          },
        },
      ],
    },
    {},
    true
  );

  assert.equal(parsedMulti.hasQuestion, true);
  assert.equal(parsedMulti.items?.length, 2);
  assert.match(parsedMulti.question, /Q1\. What is 2 \+ 2\?/);
  assert.match(parsedMulti.question, /Q2\. What is 3 \* 3\?/);
  assert.equal(parsedMulti.correctOption, '1: B | 2: B');
  assert.match(parsedMulti.answer, /Q1: 4/);
  assert.match(parsedMulti.answer, /Q2: 9/);
  assert.ok(parsedMulti.options.includes('[Q1] B. 4'));
  assert.ok(parsedMulti.options.includes('[Q2] B. 9'));
});

test('parseNvidiaAnalyzeResponse normalizes verbose option codes and system prompt orders explanation before correctOption', () => {
  const req = buildNvidiaChatCompletionPayload(
    { question: 'Which is a liquid?', options: ['A. Iron', 'B. Mercury'] },
    TEST_CONFIG
  );
  const sysText = String(req.body.messages[0].content);
  assert.ok(sysText.indexOf('"explanation"') < sysText.indexOf('"correctOption"'));

  const verboseOpt = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: 'Which is a liquid?',
              options: ['A. Iron', 'B. Mercury'],
              explanation: 'Mercury is liquid at room temperature.',
              correctOption: 'B. Mercury',
              answer: 'Mercury',
              confidence: 0.96,
              ambiguity: '',
              isIncomplete: false,
            }),
          },
        },
      ],
    },
    {},
    false
  );
  assert.equal(verboseOpt.correctOption, 'B');
  assert.deepEqual(verboseOpt.options, ['A. Iron', 'B. Mercury']);
});

test('parseNvidiaAnalyzeResponse preserves chronological A-D option order and aligns shifted correctOption to matching desktop letter', () => {
  const res = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: 'Which statement holds?',
              options: [
                'A. Never true',
                'C. This can be true',
                'B. Always false',
                'D. Impossible',
              ],
              explanation: 'Only "This can be true" holds under the given conditions.',
              correctOption: 'B',
              answer: 'This can be true',
              confidence: 0.94,
              ambiguity: '',
              isIncomplete: false,
            }),
          },
        },
      ],
    },
    {},
    true
  );

  assert.deepEqual(res.options, [
    'A. Never true',
    'B. Always false',
    'C. This can be true',
    'D. Impossible',
  ]);
  assert.equal(res.correctOption, 'C');
  assert.equal(res.answer, 'This can be true');
});

test('timeout configuration stays safely within Vercel 30s maxDuration', () => {
  const defaultCfg = getNvidiaConfig({ NVIDIA_API_KEY: 'nvapi-valid-key' });
  assert.ok(defaultCfg.timeoutMs >= 5000 && defaultCfg.timeoutMs <= 26000);

  const clampedHigh = getNvidiaConfig({
    NVIDIA_API_KEY: 'nvapi-valid-key',
    NVIDIA_REQUEST_TIMEOUT_MS: '90000',
  });
  assert.equal(clampedHigh.timeoutMs, 26000);

  const clampedLow = getNvidiaConfig({
    NVIDIA_API_KEY: 'nvapi-valid-key',
    NVIDIA_REQUEST_TIMEOUT_MS: '100',
  });
  assert.equal(clampedLow.timeoutMs, 5000);
});

test('analyzePracticeQuestion succeeds on slow response within timeout budget', async () => {
  let calls = 0;
  const res = await analyzePracticeQuestion(
    { question: 'Which gas makes up most of Earth atmosphere?', options: ['A. Oxygen', 'B. Nitrogen'] },
    {
      config: { ...TEST_CONFIG, timeoutMs: 250 },
      maxAttempts: 3,
      fetchImpl: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 40));
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'Which gas makes up most of Earth atmosphere?',
                    options: ['A. Oxygen', 'B. Nitrogen'],
                    correctOption: 'B',
                    answer: 'Nitrogen',
                    explanation: 'Nitrogen accounts for roughly 78% of dry air.',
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
  assert.equal(calls, 1);
  assert.equal(res.correctOption, 'B');
  assert.equal(res.answer, 'Nitrogen');
});

test('analyzePracticeQuestion times out without retrying stalled upstream requests', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'What is the boiling point of water at 1 atm?' },
        {
          config: { ...TEST_CONFIG, timeoutMs: 50 },
          overallBudgetMs: 200,
          maxAttempts: 3,
          baseBackoffMs: 10,
          fetchImpl: async (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              calls++;
              init?.signal?.addEventListener('abort', () => {
                reject(new DOMException('Aborted', 'AbortError'));
              });
            }),
        }
      ),
    (err: unknown) =>
      err instanceof NvidiaServiceError &&
      err.status === 504 &&
      err.code === 'TIMEOUT' &&
      err.timeoutLocation === 'nvidia_upstream_timeout'
  );
  assert.equal(calls, 1);
});

test('analyzePracticeQuestion retries transient network errors and 5xx with exponential backoff + jitter', async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const res = await analyzePracticeQuestion(
    { question: 'What is the chemical symbol for gold?' },
    {
      config: TEST_CONFIG,
      maxAttempts: 3,
      baseBackoffMs: 100,
      jitterRandom: () => 0.5,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          throw new TypeError('fetch failed: ECONNRESET');
        }
        if (calls === 2) {
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'What is the chemical symbol for gold?',
                    options: [],
                    correctOption: 'N/A',
                    answer: 'Au',
                    explanation: 'Gold is represented by Au from Latin aurum.',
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

  assert.equal(calls, 3);
  // Attempt 1 -> 100 + 0.5*50 = 125ms; Attempt 2 -> 200 + 0.5*100 = 250ms
  assert.deepEqual(sleeps, [125, 250]);
  assert.equal(res.answer, 'Au');
});

test('analyzePracticeQuestion does not retry 400, 403, 422, or malformed/empty JSON responses', async () => {
  for (const [status, body] of [
    [400, JSON.stringify({ error: { message: 'Invalid parameter' } })],
    [403, 'Forbidden'],
    [422, 'Unprocessable'],
    [200, ''],
    [200, '{malformed json'],
    [200, JSON.stringify({ error: { message: 'Upstream proxy error nvapi-secret123456' } })],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      () =>
        analyzePracticeQuestion(
          { question: 'What is the speed of light?' },
          {
            config: TEST_CONFIG,
            maxAttempts: 3,
            baseBackoffMs: 1,
            sleepImpl: async () => undefined,
            fetchImpl: async () => {
              calls++;
              return new Response(body, { status });
            },
          }
        ),
      (err: unknown) => err instanceof NvidiaServiceError
    );
    assert.equal(calls, 1, `Expected 1 call without retry for status=${status}`);
  }
});

test('buildNvidiaChatCompletionPayload scales token budget for long questions even with compact caller cap', () => {
  const longQuestion =
    'A biology student measures the rate of oxygen evolution in an aquatic plant placed at varying distances from a calibrated light source while maintaining constant dissolved bicarbonate concentration and temperature. ' +
    'Which experimental observation most directly supports the conclusion that light intensity limits the rate of photosynthesis below the saturation threshold?';
  const longOptions = [
    'A. Increasing temperature while keeping the lamp at 80 cm produces no measurable increase in bubble formation rate.',
    'B. Moving the lamp from 80 cm to 40 cm proportionally increases oxygen bubble production until flattening near 20 cm.',
    'C. Adding sodium bicarbonate at 20 cm decreases oxygen evolution due to osmotic stress on chloroplasts.',
    'D. Replacing white light with green light increases oxygen evolution across all measured distances.',
  ];

  const req = buildNvidiaChatCompletionPayload(
    { question: longQuestion, options: longOptions, maxOutputTokens: 300 },
    TEST_CONFIG
  );
  assert.ok(
    req.body.max_tokens >= 550,
    `Expected long-input token budget >= 550 to avoid JSON truncation, got ${req.body.max_tokens}`
  );
});

test('analyzePracticeQuestion retries TRUNCATED_RESPONSE with boosted max_tokens and succeeds cleanly', async () => {
  const seenMaxTokens: number[] = [];
  const res = await analyzePracticeQuestion(
    {
      question: 'Which constitutional principle establishes limits on executive authority?',
      options: ['A. Separation of powers', 'B. Absolute monarchy'],
      maxOutputTokens: 280,
    },
    {
      config: TEST_CONFIG,
      maxAttempts: 3,
      fetchImpl: async (_url, init) => {
        const parsedReq = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number };
        seenMaxTokens.push(parsedReq.max_tokens ?? 0);
        if (seenMaxTokens.length === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'length',
                  message: {
                    content:
                      '{"hasQuestion":true,"question":"Which constitutional principle establishes limits on executive authority?","options":["A. Separation of powers","B. Absolute monarchy"],"explanation":"Separation',
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'Which constitutional principle establishes limits on executive authority?',
                    options: ['A. Separation of powers', 'B. Absolute monarchy'],
                    explanation: 'Separation of powers divides authority across branches to prevent executive overreach.',
                    correctOption: 'A',
                    answer: 'Separation of powers',
                    confidence: 0.97,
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

  assert.equal(seenMaxTokens.length, 2);
  assert.ok(seenMaxTokens[1] > seenMaxTokens[0], 'Expected boosted max_tokens on retry');
  assert.equal(res.correctOption, 'A');
  assert.equal(res.answer, 'Separation of powers');
  assert.equal(res.isIncomplete, false);
});

test('parseNvidiaAnalyzeResponse safely salvages complete core fields on final truncation and rejects incomplete cutoffs', () => {
  // Truncated mid-answer must NOT be salvaged or guessed
  assert.equal(
    trySalvageTruncatedJson(
      '{"hasQuestion":true,"question":"Capital of Japan?","explanation":"Tokyo is the capital.","correctOption":"B","answer":"Tok'
    ),
    null
  );
  assert.throws(
    () =>
      parseNvidiaAnalyzeResponse(
        {
          choices: [
            {
              finish_reason: 'length',
              message: {
                content:
                  '{"hasQuestion":true,"question":"Capital of Japan?","explanation":"Tokyo is the capital.","correctOption":"B","answer":"Tok',
              },
            },
          ],
        },
        { question: 'Capital of Japan?' },
        false,
        { allowTruncatedSalvage: true }
      ),
    (err: unknown) => err instanceof NvidiaServiceError && err.code === 'TRUNCATED_RESPONSE'
  );

  // Truncated ONLY in trailing metadata after complete explanation/correctOption/answer -> salvaged as incomplete
  const salvaged = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'length',
          message: {
            content:
              '{"hasQuestion":true,"question":"Capital of Japan?","options":["A. Osaka","B. Tokyo"],"explanation":"Tokyo is the capital of Japan.","correctOption":"B","answer":"Tokyo","confidence":0.95,"ambiguity":"',
          },
        },
      ],
    },
    { question: 'Capital of Japan?', options: ['A. Osaka', 'B. Tokyo'] },
    false,
    { allowTruncatedSalvage: true }
  );

  assert.equal(salvaged.correctOption, 'B');
  assert.equal(salvaged.answer, 'Tokyo');
  assert.equal(salvaged.isIncomplete, true);
  assert.ok(salvaged.confidence <= 0.55);
  assert.match(salvaged.ambiguity, /token limit/i);
});

test('executeAnalyzePracticeRequest returns honest error status instead of fabricating Option A when key is missing', async () => {
  const prevKey = process.env.NVIDIA_API_KEY;
  delete process.env.NVIDIA_API_KEY;
  try {
    const outcome = await executeAnalyzePracticeRequest({
      question: 'Which literary device is used in the third stanza of the poem?',
      options: ['A. Metaphor', 'B. Simile', 'C. Alliteration', 'D. Irony'],
    });
    const errBody = outcome.body as Record<string, unknown>;
    assert.equal(outcome.status, 503);
    assert.equal(errBody.code, 'API_KEY_MISSING');
    assert.equal('correctOption' in errBody, false);
  } finally {
    if (prevKey !== undefined) {
      process.env.NVIDIA_API_KEY = prevKey;
    }
  }
});

test('parseNvidiaAnalyzeResponse resolves label-only MCQ answer to option body without false abstention', () => {
  const res = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: 'Which observation shows light intensity is limiting below saturation?',
              options: [
                'A. Increasing temperature has no effect.',
                'B. Moving the lamp closer increases oxygen output proportionally.',
                'C. Adding bicarbonate decreases output.',
              ],
              explanation: 'Option B shows oxygen output increasing proportionally with light intensity.',
              correctOption: 'B',
              answer: 'B',
              confidence: 0.96,
              ambiguity: '',
              isIncomplete: false,
            }),
          },
        },
      ],
    },
    {
      question: 'Which observation shows light intensity is limiting below saturation?',
      options: [
        'A. Increasing temperature has no effect.',
        'B. Moving the lamp closer increases oxygen output proportionally.',
        'C. Adding bicarbonate decreases output.',
      ],
    },
    false
  );

  assert.equal(res.correctOption, 'B');
  assert.equal(res.answer, 'Moving the lamp closer increases oxygen output proportionally.');
  assert.equal(res.verification?.verified, true);
  assert.equal(res.isIncomplete, false);
});

test('analyzePracticeQuestion aborts cleanly with CLIENT_CANCELLED when caller signal aborts without logging console.error', async () => {
  let calls = 0;
  let errorLogs = 0;
  const origError = console.error;
  console.error = () => {
    errorLogs++;
  };

  try {
    const callerController = new AbortController();
    const promise = analyzePracticeQuestion(
      {
        question: 'Which constitutional principle limits executive authority?',
        imageBase64: 'AAAA',
        mimeType: 'image/jpeg',
      },
      {
        config: TEST_CONFIG,
        maxAttempts: 3,
        signal: callerController.signal,
        fetchImpl: async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            calls++;
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
            setTimeout(() => callerController.abort(), 15);
          }),
      }
    );

    await assert.rejects(
      () => promise,
      (err: unknown) =>
        err instanceof NvidiaServiceError &&
        err.code === 'CLIENT_CANCELLED' &&
        err.status === 499
    );
    assert.equal(calls, 1);
    assert.equal(errorLogs, 0);
  } finally {
    console.error = origError;
  }
});

test('analyzePracticeQuestion recovers from stalled or network-failing vision call to text-only within shared budget', async () => {
  for (const mode of ['timeout', 'network'] as const) {
    let visionCalls = 0;
    let textCalls = 0;
    let warnCalls = 0;
    const origWarn = console.warn;
    console.warn = () => {
      warnCalls++;
    };

    try {
      const res = await analyzePracticeQuestion(
        {
          imageBase64: 'AAAA',
          mimeType: 'image/jpeg',
          question: 'Which organelle synthesizes ATP in eukaryotic cells?',
          options: ['A. Ribosome', 'B. Mitochondrion', 'C. Lysosome'],
        },
        {
          config: { ...TEST_CONFIG, timeoutMs: 800 },
          overallBudgetMs: 1000,
          maxAttempts: 2,
          baseBackoffMs: 1,
          sleepImpl: async () => undefined,
          fetchImpl: async (_url, init) => {
            const parsed = JSON.parse(String(init?.body ?? '{}')) as {
              messages?: Array<{ role: string; content: unknown }>;
            };
            const userContent = parsed.messages?.[1]?.content;
            const isVisionCall = Array.isArray(userContent);

            if (isVisionCall) {
              visionCalls++;
              if (mode === 'timeout') {
                return await new Promise<Response>((_resolve, reject) => {
                  init?.signal?.addEventListener('abort', () => {
                    reject(new DOMException('Aborted', 'AbortError'));
                  });
                });
              }
              throw new TypeError('fetch failed', {
                cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
              });
            }

            textCalls++;
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: 'stop',
                    message: {
                      content: JSON.stringify({
                        hasQuestion: true,
                        question: 'Which organelle synthesizes ATP in eukaryotic cells?',
                        options: ['A. Ribosome', 'B. Mitochondrion', 'C. Lysosome'],
                        explanation: 'Mitochondria generate most cellular ATP via oxidative phosphorylation.',
                        correctOption: 'B',
                        answer: 'Mitochondrion',
                        confidence: 0.98,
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

      assert.ok(visionCalls >= 1);
      assert.equal(textCalls, 1);
      assert.equal(warnCalls, 0);
      assert.equal(res.correctOption, 'B');
      assert.equal(res.answer, 'Mitochondrion');
    } finally {
      console.warn = origWarn;
    }
  }
});

test('getBackendTotalBudgetMs respects Vercel 30s limit while allowing 42s on Express/Node servers', () => {
  assert.equal(getBackendTotalBudgetMs({ VERCEL: '1' }), 26000);
  assert.equal(getBackendTotalBudgetMs({}), 42000);
});

test('parseNvidiaAnalyzeResponse keeps Q1 options before Q2 options even when top-level options lack [Q1]/[Q2] prefixes', () => {
  const parsed = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: 'Q1. Integral?\n\nQ2. Force?',
              options: ['A. 14', 'B. 18', 'A. 10 N', 'B. 14 N'],
              explanation: 'Question 1: 18. Question 2: 14 N.',
              correctOption: '1: B | 2: B',
              answer: 'Q1: 18 | Q2: 14 N',
              confidence: 0.96,
              ambiguity: '',
              isIncomplete: false,
              items: [
                {
                  question: 'Integral?',
                  options: ['A. 14', 'B. 18'],
                  explanation: 'Evaluates to 18.',
                  correctOption: 'B',
                  answer: '18',
                },
                {
                  question: 'Force?',
                  options: ['A. 10 N', 'B. 14 N'],
                  explanation: 'F = ma = 14 N.',
                  correctOption: 'B',
                  answer: '14 N',
                },
              ],
            }),
          },
        },
      ],
    },
    {},
    true
  );

  assert.deepEqual(parsed.options, ['[Q1] A. 14', '[Q1] B. 18', '[Q2] A. 10 N', '[Q2] B. 14 N']);
});

test('parseNvidiaAnalyzeResponse adds sequential A-D prefixes to unlabeled Vision options without shuffling prose starting with A-F', async () => {
  const { reconcileSourceOptions, sortOptionsChronologically } = await import('./practiceVerifier');

  // Unprefixed prose options starting with single letters A/B/C/E must stay in original top-to-bottom order
  const unprefixedProse = ['C elegans', 'A ribosome', 'E coli', 'B lymphocyte'];
  assert.deepEqual(sortOptionsChronologically(unprefixedProse), unprefixedProse);

  // Vision AI response without explicit A-D prefixes gets clean sequential A-D labels while keeping order
  const parsed = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: 'Which data structure uses LIFO ordering?',
              options: ['A queue', 'Stack', 'C heap', 'Graph'],
              explanation: 'A stack uses Last-In, First-Out (LIFO) ordering.',
              correctOption: 'B',
              answer: 'Stack',
              confidence: 0.98,
              ambiguity: '',
              isIncomplete: false,
            }),
          },
        },
      ],
    },
    {},
    true
  );

  assert.deepEqual(parsed.options, ['A. A queue', 'B. Stack', 'C. C heap', 'D. Graph']);
  assert.equal(parsed.correctOption, 'B');
  assert.equal(parsed.answer, 'Stack');

  // When OCR had a missing option gap on an image scan, Vision AI's complete A-D list is recovered
  const recovered = reconcileSourceOptions(
    ['A. Ag', 'C. Au', 'D. Cu'],
    ['A. Ag', 'B. Fe', 'C. Au', 'D. Cu'],
    { hasImage: true }
  );
  assert.deepEqual(recovered.options, ['A. Ag', 'B. Fe', 'C. Au', 'D. Cu']);
});

test('parseNvidiaAnalyzeResponse recovers embedded JSON and defaults missing explanation cleanly', () => {
  const embeddedRes = parseNvidiaAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content:
              'Here is the extracted result:\n```json\n{"hasQuestion":true,"question":"What is 9 + 6?","options":["A. 14","B. 15","C. 16"],"correctOption":"B","answer":"","explanation":""}\n```\nDone.',
          },
        },
      ],
    },
    { question: 'What is 9 + 6?', options: ['A. 14', 'B. 15', 'C. 16'] },
    false
  );

  assert.equal(embeddedRes.correctOption, 'B');
  assert.equal(embeddedRes.answer, '15');
  assert.ok(embeddedRes.explanation.length > 0);
});

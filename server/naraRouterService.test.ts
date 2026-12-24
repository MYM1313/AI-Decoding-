import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzePracticeQuestion,
  buildNaraRouterChatPayload,
  DEFAULT_NARAROUTER_BASE_URL,
  DEFAULT_NARAROUTER_FALLBACK_MODEL,
  DEFAULT_NARAROUTER_MODEL,
  mapNaraRouterHttpError,
  NaraRouterServiceError,
  parseNaraRouterAnalyzeResponse,
  type NaraRouterRuntimeConfig,
} from './naraRouterService.ts';
import { NaraRouterKeyPool } from './naraRouterPool.ts';
import { NaraRouterRateLimiter } from './naraRouterLimiter.ts';

const TEST_CONFIG: NaraRouterRuntimeConfig = {
  baseUrl: DEFAULT_NARAROUTER_BASE_URL,
  model: DEFAULT_NARAROUTER_MODEL,
  visionModel: DEFAULT_NARAROUTER_MODEL,
  fallbackModel: DEFAULT_NARAROUTER_FALLBACK_MODEL,
  timeoutMs: 5000,
  rpmLimit: 30,
};

function makeSolvedResponse(answer: string, usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: 'Who wrote the play Hamlet?',
              options: ['A. Charles Dickens', 'B. William Shakespeare', 'C. Mark Twain', 'D. Jane Austen'],
              correctOption: 'B',
              answer,
              explanation: 'William Shakespeare wrote Hamlet.',
              confidence: 0.98,
              ambiguity: '',
              isIncomplete: false,
            }),
          },
        },
      ],
      ...(usage ? { usage } : {}),
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

test('mapNaraRouterHttpError separates 400, unsupported image, 401, 403, 429 RPM, 402/429 quota, 404 model, and 503 outage', () => {
  assert.equal(mapNaraRouterHttpError(400, 'Bad payload', 'm').code, 'BAD_REQUEST');
  assert.equal(
    mapNaraRouterHttpError(400, 'Unsupported image format provided', 'm', null, true).code,
    'UNSUPPORTED_IMAGE'
  );
  assert.equal(mapNaraRouterHttpError(401, 'Invalid key', 'm').code, 'UNAUTHORIZED');
  assert.equal(mapNaraRouterHttpError(403, 'Model forbidden', 'm').code, 'PERMISSION_DENIED');
  assert.equal(mapNaraRouterHttpError(404, 'Model not found', 'm').code, 'MODEL_UNAVAILABLE');

  const rpm429 = mapNaraRouterHttpError(429, 'Too many requests per minute', 'm', new Headers({ 'Retry-After': '7' }));
  assert.equal(rpm429.code, 'RATE_LIMITED');
  assert.equal(rpm429.status, 429);
  assert.equal(rpm429.retryAfterSec, 7);

  const quota402 = mapNaraRouterHttpError(402, 'Insufficient credits', 'm');
  assert.equal(quota402.code, 'QUOTA_EXCEEDED');

  const quota429 = mapNaraRouterHttpError(429, 'Token quota exceeded for this account', 'm');
  assert.equal(quota429.code, 'QUOTA_EXCEEDED');

  const outage503 = mapNaraRouterHttpError(503, 'Service unavailable', 'm');
  assert.equal(outage503.code, 'PROVIDER_UNAVAILABLE');
  assert.equal(outage503.status, 503);
  assert.notEqual(outage503.code, rpm429.code);
});

test('analyzePracticeQuestion rotates keys ONLY on token quota exhaustion and attaches apiKeyLabel + real token usage', async () => {
  const pool = new NaraRouterKeyPool(() => ({
    NARAROUTER_API_KEY_1: 'sk-nry-fake-key-one-1111',
    NARAROUTER_API_KEY_2: 'sk-nry-fake-key-two-2222',
  }));
  const limiter = new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });
  const usedAuthHeaders: string[] = [];

  const res = await analyzePracticeQuestion(
    { question: 'Who wrote the play Hamlet?', options: ['A. Charles Dickens', 'B. William Shakespeare'] },
    {
      config: TEST_CONFIG,
      keyPool: pool,
      limiter,
      maxAttempts: 1,
      fetchImpl: async (_url, init) => {
        const auth = new Headers(init?.headers).get('Authorization') || '';
        usedAuthHeaders.push(auth);
        if (usedAuthHeaders.length === 1) {
          return new Response(JSON.stringify({ error: { message: 'Token quota exceeded' } }), { status: 402 });
        }
        return makeSolvedResponse('William Shakespeare', {
          prompt_tokens: 90,
          completion_tokens: 35,
          total_tokens: 125,
        });
      },
    }
  );

  assert.equal(usedAuthHeaders.length, 2);
  assert.match(usedAuthHeaders[0], /one-1111/);
  assert.match(usedAuthHeaders[1], /two-2222/);
  assert.equal(res.provider, 'nararouter');
  assert.equal(res.apiKeyId, 'api-2');
  assert.equal(res.apiKeyLabel, 'api 2');
  assert.deepEqual(res.usage, {
    promptTokens: 90,
    completionTokens: 35,
    totalTokens: 125,
  });
});

test('analyzePracticeQuestion NEVER rotates keys for provider HTTP 429 RPM limit or HTTP 503 outage', async () => {
  for (const scenario of [
    { status: 429, body: 'Rate limit: 30 requests per minute exceeded', expectedCode: 'RATE_LIMITED' },
    { status: 503, body: 'Upstream provider unavailable', expectedCode: 'PROVIDER_UNAVAILABLE' },
  ]) {
    const pool = new NaraRouterKeyPool(() => ({
      NARAROUTER_API_KEY_1: 'sk-nry-fake-key-one-1111',
      NARAROUTER_API_KEY_2: 'sk-nry-fake-key-two-2222',
    }));
    const limiter = new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });
    const usedKeys: string[] = [];

    await assert.rejects(
      () =>
        analyzePracticeQuestion(
          { question: `Non-rotation test for HTTP ${scenario.status} response` },
          {
            config: TEST_CONFIG,
            keyPool: pool,
            limiter,
            maxAttempts: 1,
            suppressFailureLog: true,
            fetchImpl: async (_url, init) => {
              usedKeys.push(new Headers(init?.headers).get('Authorization') || '');
              return new Response(JSON.stringify({ error: scenario.body }), { status: scenario.status });
            },
          }
        ),
      (err: unknown) => err instanceof NaraRouterServiceError && err.code === scenario.expectedCode
    );

    // api-1 must remain active; api-2 must NEVER be used for RPM 429 or 503!
    assert.equal(pool.getActiveCredential()?.id, 'api-1', `Key must not rotate on HTTP ${scenario.status}`);
    assert.ok(usedKeys.every((h) => h.includes('one-1111')), `Expected only api-1 to be used for HTTP ${scenario.status}`);
  }
});

test('analyzePracticeQuestion falls back to NARAROUTER_FALLBACK_MODEL when primary model returns 404', async () => {
  const pool = new NaraRouterKeyPool(() => ({
    NARAROUTER_API_KEY_1: 'sk-nry-fake-key-one-1111',
  }));
  const limiter = new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });
  const modelsRequested: string[] = [];

  const res = await analyzePracticeQuestion(
    { question: 'Who wrote the play Hamlet?', options: ['A. Charles Dickens', 'B. William Shakespeare'] },
    {
      config: TEST_CONFIG,
      keyPool: pool,
      limiter,
      maxAttempts: 1,
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as { model: string };
        modelsRequested.push(parsed.model);
        if (parsed.model === DEFAULT_NARAROUTER_MODEL) {
          return new Response(JSON.stringify({ error: 'Model not found' }), { status: 404 });
        }
        return makeSolvedResponse('William Shakespeare');
      },
    }
  );

  assert.deepEqual(modelsRequested, [DEFAULT_NARAROUTER_MODEL, DEFAULT_NARAROUTER_FALLBACK_MODEL]);
  assert.equal(res.modelUsed, DEFAULT_NARAROUTER_FALLBACK_MODEL);
  assert.equal(res.answer, 'William Shakespeare');
});

test('analyzePracticeQuestion rejects with QUOTA_EXCEEDED without leaking secrets when all keys are exhausted', async () => {
  const secret = 'sk-nry-ULTRA_SECRET_DO_NOT_LEAK_9999';
  const pool = new NaraRouterKeyPool(() => ({
    NARAROUTER_API_KEY_1: secret,
  }));
  const limiter = new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });

  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'Exhausted key secret redaction check question' },
        {
          config: TEST_CONFIG,
          keyPool: pool,
          limiter,
          maxAttempts: 1,
          suppressFailureLog: true,
          fetchImpl: async () =>
            new Response(JSON.stringify({ error: `Quota exhausted for key ${secret}` }), { status: 402 }),
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof NaraRouterServiceError);
      assert.equal(err.code, 'QUOTA_EXCEEDED');
      assert.ok(!err.message.includes(secret), 'Error message must never leak API key');
      return true;
    }
  );
});

test('analyzePracticeQuestion uses strictly 1 upstream attempt on HTTP 503 outage without fallback fan-out', async () => {
  const pool = new NaraRouterKeyPool(() => ({
    NARAROUTER_API_KEY_1: 'sk-nry-fake-key-one-1111',
  }));
  const limiter = new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });
  const requestedModels: string[] = [];

  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'Outage conservation test question one' },
        {
          config: TEST_CONFIG,
          keyPool: pool,
          limiter,
          maxAttempts: 2,
          baseBackoffMs: 1,
          sleepImpl: async () => undefined,
          suppressFailureLog: true,
          fetchImpl: async (_url, init) => {
            const parsed = JSON.parse(String(init?.body)) as { model: string };
            requestedModels.push(parsed.model);
            return new Response(JSON.stringify({ error: 'Upstream unavailable' }), { status: 503 });
          },
        }
      ),
    (err: unknown) => err instanceof NaraRouterServiceError && err.code === 'PROVIDER_UNAVAILABLE'
  );
  assert.deepEqual(requestedModels, [DEFAULT_NARAROUTER_MODEL]);
});

test('SYSTEM_PROMPT enforces silent verification, answer-only output, and best option even at 1% confidence', () => {
  const built = buildNaraRouterChatPayload(
    {
      question: '1. Which organelle produces ATP?',
      options: ['A. Ribosome', 'B. Mitochondria', 'C. Lysosome', 'D. Golgi'],
    },
    TEST_CONFIG
  );
  const sysPrompt = String(built.body.messages[0].content);
  assert.match(sysPrompt, /Silently verify/i);
  assert.match(sysPrompt, /Do NOT generate any explanation/i);
  assert.match(sysPrompt, /0\.01-0\.35/);
});

test('parseNaraRouterAnalyzeResponse strips explanation on normal answers, salvages truncated answer-only JSON, and preserves embedded/1% options', () => {
  const normal = parseNaraRouterAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: '1. Which organelle produces ATP?',
              options: ['A. Ribosome', 'B. Mitochondria', 'C. Lysosome', 'D. Golgi'],
              correctOption: 'B',
              answer: 'Mitochondria',
              explanation: 'Unwanted prose that should be stripped.',
              confidence: 0.96,
              ambiguity: '',
              isIncomplete: false,
            }),
          },
        },
      ],
    },
    { question: '1. Which organelle produces ATP?', options: ['A. Ribosome', 'B. Mitochondria', 'C. Lysosome', 'D. Golgi'] },
    false
  );
  assert.equal(normal.correctOption, 'B');
  assert.equal(normal.answer, 'Mitochondria');
  assert.equal(normal.explanation, '');

  const embeddedLow = parseNaraRouterAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              hasQuestion: true,
              question: '2. Blurry scan question?',
              options: ['A. Alpha', 'B. Beta', 'C. Gamma', 'D. Delta'],
              correctOption: 'N/A',
              answer: 'The answer is C',
              confidence: 0.01,
              ambiguity: 'Too blurry to confirm full wording.',
              isIncomplete: true,
            }),
          },
        },
      ],
    },
    { question: '2. Blurry scan question?', options: ['A. Alpha', 'B. Beta', 'C. Gamma', 'D. Delta'] },
    true
  );
  assert.equal(embeddedLow.correctOption, 'C');
  assert.equal(embeddedLow.answer, 'Gamma');
  assert.equal(embeddedLow.confidence, 0.01);
  assert.equal(embeddedLow.isIncomplete, true);

  const salvaged = parseNaraRouterAnalyzeResponse(
    {
      choices: [
        {
          finish_reason: 'length',
          message: {
            content:
              '{"hasQuestion":true,"question":"3. What is H2O?","options":["A. Salt","B. Water"],"correctOption":"B","answer":"Water","confidence":0.9,"ambig',
          },
        },
      ],
    },
    { question: '3. What is H2O?', options: ['A. Salt', 'B. Water'] },
    false,
    { allowTruncatedSalvage: true }
  );
  assert.equal(salvaged.correctOption, 'B');
  assert.equal(salvaged.answer, 'Water');
});

test('analyzePracticeQuestion routes immediately to healthy fallbackModel after primary returns 503 without extra fan-out', async () => {
  const pool = new NaraRouterKeyPool(() => ({
    NARAROUTER_API_KEY_1: 'sk-nry-fake-key-one-1111',
  }));
  const limiter = new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });
  const requestedModels: string[] = [];

  // Call 1 hits primary model -> receives 503 -> marks primary temporarily unavailable
  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        { question: 'Primary 503 routing test question' },
        {
          config: TEST_CONFIG,
          keyPool: pool,
          limiter,
          maxAttempts: 1,
          suppressFailureLog: true,
          fetchImpl: async (_url, init) => {
            const parsed = JSON.parse(String(init?.body)) as { model: string };
            requestedModels.push(parsed.model);
            return new Response(JSON.stringify({ error: 'Upstream unavailable' }), { status: 503 });
          },
        }
      ),
    (err: unknown) => err instanceof NaraRouterServiceError && err.code === 'PROVIDER_UNAVAILABLE'
  );
  assert.deepEqual(requestedModels, [DEFAULT_NARAROUTER_MODEL]);

  // Call 2 immediately moves healthy fallbackModel to the front of the queue (1 request!)
  const res = await analyzePracticeQuestion(
    { question: 'Primary 503 routing test question retry' },
    {
      config: TEST_CONFIG,
      keyPool: pool,
      limiter,
      maxAttempts: 1,
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as { model: string };
        requestedModels.push(parsed.model);
        return makeSolvedResponse('William Shakespeare');
      },
    }
  );
  assert.deepEqual(requestedModels, [DEFAULT_NARAROUTER_MODEL, DEFAULT_NARAROUTER_FALLBACK_MODEL]);
  assert.equal(res.modelUsed, DEFAULT_NARAROUTER_FALLBACK_MODEL);
});

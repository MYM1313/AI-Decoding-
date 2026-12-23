import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePracticeQuestionRequest,
  DEFAULT_CLIENT_TIMEOUT_MS,
  parseRetryAfterMs,
  PracticeApiError,
} from './practiceClient';

test('parseRetryAfterMs parses numeric seconds and future HTTP dates safely', () => {
  assert.equal(parseRetryAfterMs('5'), 5000);
  assert.equal(parseRetryAfterMs('300'), 120000);
  assert.equal(parseRetryAfterMs('invalid'), undefined);

  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const futureDate = new Date(now + 12_000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, now), 12000);

  const pastDate = new Date(now - 5_000).toUTCString();
  assert.equal(parseRetryAfterMs(pastDate, now), undefined);
});

test('DEFAULT_CLIENT_TIMEOUT_MS exceeds backend 26s budget and Vercel 30s limit', () => {
  assert.ok(DEFAULT_CLIENT_TIMEOUT_MS > 30000);
});

test('analyzePracticeQuestionRequest parses valid response and slow response within timeout', async () => {
  let calls = 0;
  const result = await analyzePracticeQuestionRequest(
    { question: 'What is the capital of Japan?', options: ['A. Seoul', 'B. Tokyo'] },
    {
      timeoutMs: 400,
      fetchImpl: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 35));
        return new Response(
          JSON.stringify({
            hasQuestion: true,
            question: 'What is the capital of Japan?',
            options: ['A. Seoul', 'B. Tokyo'],
            correctOption: 'B',
            answer: 'Tokyo',
            explanation: 'Tokyo is the capital of Japan.',
            confidence: 0.99,
            ambiguity: '',
            isIncomplete: false,
          }),
          { status: 200, headers: { 'X-Processing-Duration-Ms': '35' } }
        );
      },
    }
  );

  assert.equal(calls, 1);
  assert.equal(result.data.correctOption, 'B');
  assert.equal(result.data.answer, 'Tokyo');
  assert.equal(result.durationMs, 35);
});

test('analyzePracticeQuestionRequest retries transient network failure and raw gateway 502 with exponential backoff + jitter', async () => {
  let calls = 0;
  const sleeps: number[] = [];

  const result = await analyzePracticeQuestionRequest(
    { question: 'What is the atomic number of carbon?' },
    {
      timeoutMs: 2000,
      maxAttempts: 3,
      baseBackoffMs: 50,
      jitterRandom: () => 0.5,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          throw new TypeError('Failed to fetch');
        }
        if (calls === 2) {
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(
          JSON.stringify({
            hasQuestion: true,
            question: 'What is the atomic number of carbon?',
            options: [],
            correctOption: 'N/A',
            answer: '6',
            explanation: 'Carbon has 6 protons.',
            confidence: 0.98,
            ambiguity: '',
            isIncomplete: false,
          }),
          { status: 200 }
        );
      },
    }
  );

  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [63, 125]);
  assert.equal(result.data.answer, '6');
});

test('analyzePracticeQuestionRequest does not retry 401, 400, 429, backend 502/504, or malformed responses', async () => {
  const cases: Array<{
    name: string;
    response: () => Response;
    expectedCode: PracticeApiError['code'];
  }> = [
    {
      name: '401 auth failure',
      response: () => new Response(JSON.stringify({ error: 'Invalid API key', code: 'UNAUTHORIZED' }), { status: 401 }),
      expectedCode: 'AUTH_ERROR',
    },
    {
      name: '403 permission denied',
      response: () => new Response(JSON.stringify({ error: 'Forbidden', code: 'PERMISSION_DENIED' }), { status: 403 }),
      expectedCode: 'PERMISSION_DENIED',
    },
    {
      name: '400 bad request',
      response: () => new Response(JSON.stringify({ error: 'Invalid question', code: 'BAD_REQUEST' }), { status: 400 }),
      expectedCode: 'BAD_REQUEST',
    },
    {
      name: '400 unsupported image',
      response: () => new Response(JSON.stringify({ error: 'Unsupported image', code: 'UNSUPPORTED_IMAGE' }), { status: 400 }),
      expectedCode: 'UNSUPPORTED_IMAGE',
    },
    {
      name: '429 rate limited (RPM)',
      response: () =>
        new Response(JSON.stringify({ error: 'Rate limit exceeded', code: 'RATE_LIMITED' }), {
          status: 429,
          headers: { 'Retry-After': '4' },
        }),
      expectedCode: 'RATE_LIMITED',
    },
    {
      name: '429 token quota exhausted',
      response: () =>
        new Response(JSON.stringify({ error: 'Token quota exhausted', code: 'QUOTA_EXCEEDED' }), {
          status: 429,
          headers: { 'Retry-After': '30' },
        }),
      expectedCode: 'QUOTA_EXCEEDED',
    },
    {
      name: '502 backend already retried',
      response: () => new Response(JSON.stringify({ error: 'Upstream error', code: 'AI_UPSTREAM_ERROR' }), { status: 502 }),
      expectedCode: 'API_ERROR',
    },
    {
      name: '503 provider unavailable',
      response: () =>
        new Response(
          JSON.stringify({
            error: 'NaraRouter provider service is temporarily unavailable.',
            code: 'PROVIDER_UNAVAILABLE',
          }),
          { status: 503, headers: { 'Retry-After': '15' } }
        ),
      expectedCode: 'PROVIDER_UNAVAILABLE',
    },
    {
      name: '502 model unavailable',
      response: () =>
        new Response(
          JSON.stringify({
            error: 'NaraRouter model is temporarily unavailable.',
            code: 'MODEL_UNAVAILABLE',
          }),
          { status: 502 }
        ),
      expectedCode: 'MODEL_UNAVAILABLE',
    },
    {
      name: '504 backend timeout',
      response: () => new Response(JSON.stringify({ error: 'NaraRouter API request timed out.', code: 'TIMEOUT' }), { status: 504 }),
      expectedCode: 'TIMEOUT',
    },
    {
      name: '200 malformed non-JSON',
      response: () => new Response('<html>bad gateway</html>', { status: 200 }),
      expectedCode: 'INVALID_RESPONSE',
    },
    {
      name: '200 empty body',
      response: () => new Response('', { status: 200 }),
      expectedCode: 'INVALID_RESPONSE',
    },
    {
      name: '200 missing schema fields',
      response: () => new Response(JSON.stringify({ hasQuestion: true, question: 'Only question' }), { status: 200 }),
      expectedCode: 'INVALID_RESPONSE',
    },
  ];

  for (const tc of cases) {
    let calls = 0;
    await assert.rejects(
      () =>
        analyzePracticeQuestionRequest(
          { question: `Test case: ${tc.name}` },
          {
            timeoutMs: 1000,
            maxAttempts: 3,
            baseBackoffMs: 1,
            sleepImpl: async () => undefined,
            fetchImpl: async () => {
              calls++;
              return tc.response();
            },
          }
        ),
      (err: unknown) => err instanceof PracticeApiError && err.code === tc.expectedCode
    );
    assert.equal(calls, 1, `${tc.name} should not be retried by client`);
  }
});

test('analyzePracticeQuestionRequest aborts cleanly on client timeout without retrying', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      analyzePracticeQuestionRequest(
        { question: 'Hung client timeout test question' },
        {
          timeoutMs: 60,
          maxAttempts: 3,
          fetchImpl: async (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              calls++;
              init?.signal?.addEventListener('abort', () => {
                reject(new DOMException('Aborted', 'AbortError'));
              });
            }),
        }
      ),
    (err: unknown) => err instanceof PracticeApiError && err.code === 'TIMEOUT'
  );
  assert.equal(calls, 1);
});

test('analyzePracticeQuestionRequest deduplicates concurrent identical requests even when AbortSignal is passed', async () => {
  let calls = 0;
  const c1 = new AbortController();
  const c2 = new AbortController();

  const sharedFetch: typeof fetch = async (_url, init) =>
    new Promise<Response>((resolve, reject) => {
      calls++;
      const tm = setTimeout(() => {
        resolve(
          new Response(
            JSON.stringify({
              hasQuestion: true,
              question: 'Deduplicated question text here',
              options: [],
              correctOption: 'N/A',
              answer: '42',
              explanation: 'Dedup test.',
              confidence: 0.95,
              ambiguity: '',
              isIncomplete: false,
            }),
            { status: 200 }
          )
        );
      }, 45);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(tm);
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });

  const p1 = analyzePracticeQuestionRequest(
    { question: 'Deduplicated question text here' },
    { signal: c1.signal, fetchImpl: sharedFetch }
  );
  const p2 = analyzePracticeQuestionRequest(
    { question: 'Deduplicated question text here' },
    { signal: c2.signal, fetchImpl: sharedFetch }
  );

  // Aborting caller 1 should NOT kill caller 2's shared request
  c1.abort();
  await assert.rejects(
    () => p1,
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError'
  );
  const r2 = await p2;
  assert.equal(calls, 1);
  assert.equal(r2.data.answer, '42');
});

test('analyzePracticeQuestionRequest extracts routingTier and model metadata from response headers or body', async () => {
  const fromHeader = await analyzePracticeQuestionRequest(
    { question: 'He goes to school by bus.' },
    {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            hasQuestion: true,
            question: 'He goes to school by bus.',
            options: ['A. True', 'B. False'],
            correctOption: 'A',
            answer: 'True',
            confidence: 0.97,
          }),
          {
            status: 200,
            headers: {
              'X-Routing-Tier': 'fast-easy',
              'X-Model-Used': 'glm-5.3-flash-free',
              'X-Api-Key-Label': 'api 1',
              'X-Processing-Duration-Ms': '120',
            },
          }
        ),
    }
  );
  assert.equal(fromHeader.data.routingTier, 'fast-easy');
  assert.equal(fromHeader.data.modelUsed, 'glm-5.3-flash-free');
  assert.equal(fromHeader.data.apiKeyLabel, 'api 1');
  assert.equal(fromHeader.durationMs, 120);
});



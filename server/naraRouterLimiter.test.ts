import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NaraRouterRateLimiter,
  RateLimitExceededError,
  resolveConfiguredRpmLimit,
} from './naraRouterLimiter.ts';

test('resolveConfiguredRpmLimit hard-caps at 30 RPM maximum', () => {
  assert.equal(resolveConfiguredRpmLimit({}), 30);
  assert.equal(resolveConfiguredRpmLimit({ NARAROUTER_RPM_LIMIT: '15' }), 15);
  assert.equal(resolveConfiguredRpmLimit({ NARAROUTER_RPM_LIMIT: '100' }), 30);
  assert.equal(resolveConfiguredRpmLimit({ NARAROUTER_RPM_LIMIT: 'invalid' }), 30);
  assert.equal(resolveConfiguredRpmLimit({ NARAROUTER_RPM_LIMIT: '0' }), 30);
});

test('NaraRouterRateLimiter enforces strict 30 RPM rolling 60s cap and rejects overflow with 429 + Retry-After', async () => {
  let fakeNow = 1_000_000;
  const limiter = new NaraRouterRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    maxQueueSize: 0,
    defaultMaxWaitMs: 500,
    nowMs: () => fakeNow,
  });

  // Burst 30 concurrent acquisitions — all 30 must succeed immediately
  await Promise.all(Array.from({ length: 30 }, () => limiter.acquire()));
  const snapAtCap = limiter.getSnapshot();
  assert.equal(snapAtCap.requestsInWindow, 30);
  assert.equal(snapAtCap.remainingInWindow, 0);
  assert.equal(snapAtCap.totalAllowed, 30);

  // 31st request must be rejected cleanly with HTTP 429 and Retry-After
  await assert.rejects(
    () => limiter.acquire(),
    (err: unknown) =>
      err instanceof RateLimitExceededError &&
      err.status === 429 &&
      err.code === 'RATE_LIMITED' &&
      err.retryAfterSec >= 1
  );
  assert.equal(limiter.getSnapshot().totalRejected, 1);

  // Advance clock by 30s — still inside 60s rolling window
  fakeNow += 30_000;
  assert.equal(limiter.getSnapshot().requestsInWindow, 30);

  // Advance past 60s — rolling window frees all 30 slots
  fakeNow += 31_000;
  assert.equal(limiter.getSnapshot().requestsInWindow, 0);
  assert.equal(limiter.getSnapshot().remainingInWindow, 30);
  await limiter.acquire();
  assert.equal(limiter.getSnapshot().requestsInWindow, 1);
});

test('NaraRouterRateLimiter queues excess requests safely and releases them when window rolls', async () => {
  const limiter = new NaraRouterRateLimiter({
    windowMs: 120,
    maxRequests: 2,
    maxQueueSize: 2,
    defaultMaxWaitMs: 500,
  });

  const timestamps: number[] = [];
  await limiter.acquire();
  timestamps.push(Date.now());
  await limiter.acquire();
  timestamps.push(Date.now());

  // 3rd request should wait in queue until the 120ms rolling window frees a slot
  const p3 = limiter.acquire().then(() => timestamps.push(Date.now()));
  assert.equal(limiter.getSnapshot().queueDepth, 1);
  assert.equal(limiter.getSnapshot().totalQueued, 1);

  await p3;
  assert.ok(timestamps[2] - timestamps[0] >= 100, 'Expected queued request to wait for rolling window');
  assert.equal(limiter.getSnapshot().totalAllowed, 3);
});

test('NaraRouterRateLimiter removes aborted queued callers without leaking queue slots', async () => {
  const limiter = new NaraRouterRateLimiter({
    windowMs: 400,
    maxRequests: 1,
    maxQueueSize: 2,
    defaultMaxWaitMs: 2000,
  });

  await limiter.acquire();
  const controller = new AbortController();
  const queuedPromise = limiter.acquire({ signal: controller.signal });
  assert.equal(limiter.getSnapshot().queueDepth, 1);

  controller.abort();
  await assert.rejects(
    queuedPromise,
    (err: unknown) => err instanceof Error && (err as Error & { code?: string }).code === 'CLIENT_CANCELLED'
  );
  assert.equal(limiter.getSnapshot().queueDepth, 0);
});

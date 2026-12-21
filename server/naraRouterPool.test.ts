import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractProviderQuotaHeaders,
  maskApiKey,
  NaraRouterKeyPool,
  sanitizeSecretMessage,
} from './naraRouterPool.ts';

test('maskApiKey and sanitizeSecretMessage never expose full API keys', () => {
  const fakeKey = 'sk-nry-FAKE_TEST_SECRET_VALUE_987654';
  const masked = maskApiKey(fakeKey);
  assert.ok(!masked.includes('FAKE_TEST_SECRET'), 'Masked key must not reveal body');
  assert.ok(masked.endsWith('7654'));

  const sanitized = sanitizeSecretMessage(`Upstream rejected Bearer ${fakeKey} and key nvapi-abcdef123456789`);
  assert.ok(!sanitized.includes(fakeKey));
  assert.ok(!sanitized.includes('nvapi-abcdef123456789'));
  assert.ok(sanitized.includes('[REDACTED]'));
});

test('extractProviderQuotaHeaders returns honest nulls when provider omits quota headers', () => {
  const empty = extractProviderQuotaHeaders(new Headers());
  assert.equal(empty.remaining, null);
  assert.equal(empty.limit, null);
  assert.equal(empty.resetAt, null);

  const present = extractProviderQuotaHeaders(
    new Headers({
      'x-ratelimit-remaining-tokens': '42000',
      'x-ratelimit-limit-tokens': '100000',
      'x-ratelimit-reset-tokens': '60s',
    })
  );
  assert.equal(present.remaining, 42000);
  assert.equal(present.limit, 100000);
  assert.equal(present.resetAt, '60s');
});

test('NaraRouterKeyPool manages 4 keys, rotates smoothly on quota exhaustion, tracks real tokens, and never leaks secrets', () => {
  const pool = new NaraRouterKeyPool(() => ({
    NARAROUTER_API_KEY_1: 'sk-nry-test-slot-one-aaaa',
    NARAROUTER_API_KEY_2: 'sk-nry-test-slot-two-bbbb',
    NARAROUTER_API_KEY_3: 'sk-nry-test-slot-three-cccc',
    NARAROUTER_API_KEY_4: 'sk-nry-test-slot-four-dddd',
  }));

  assert.equal(pool.getConfiguredCount(), 4);
  assert.equal(pool.getActiveCredential()?.id, 'api-1');
  assert.equal(pool.getActiveCredential()?.shortLabel, 'api 1');

  pool.recordAttemptStart('api-1');
  pool.recordSuccess('api-1', 'gpt-6-luna-free', {
    promptTokens: 120,
    completionTokens: 45,
    totalTokens: 165,
  });

  // Rotate from api-1 -> api-2
  const k2 = pool.markQuotaExhaustedAndRotate('api-1', 'Insufficient credits');
  assert.equal(k2?.id, 'api-2');
  assert.equal(pool.getActiveCredential()?.shortLabel, 'api 2');

  // Rotate through remaining keys to exhaustion
  assert.equal(pool.markQuotaExhaustedAndRotate('api-2', 'Tokens over')?.id, 'api-3');
  assert.equal(pool.markQuotaExhaustedAndRotate('api-3', 'Tokens over')?.id, 'api-4');
  assert.equal(pool.markQuotaExhaustedAndRotate('api-4', 'Tokens over'), null);
  assert.equal(pool.areAllConfiguredKeysExhausted(), true);
  assert.equal(pool.getActiveCredential(), null);

  // Public snapshot must contain masked keys only and zero raw secrets
  const snap = pool.getPublicSnapshot();
  const json = JSON.stringify(snap);
  assert.ok(!json.includes('sk-nry-test-slot-one-aaaa'));
  assert.ok(!json.includes('sk-nry-test-slot-two-bbbb'));
  assert.ok(!json.includes('sk-nry-test-slot-three-cccc'));
  assert.ok(!json.includes('sk-nry-test-slot-four-dddd'));
  assert.equal(snap.totalTokens, 165);
  assert.equal(snap.providerQuota.remaining, null);

  // Resetting a single key restores it cleanly
  assert.equal(pool.resetExhaustedStatus('api-2'), 1);
  assert.equal(pool.areAllConfiguredKeysExhausted(), false);
  assert.equal(pool.getActiveCredential()?.id, 'api-2');
});

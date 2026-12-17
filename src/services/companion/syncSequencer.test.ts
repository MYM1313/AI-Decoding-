import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareStudyItemsChronologically,
  decodeOrderedClientItemId,
  encodeOrderedClientItemId,
  nextSyncSequence,
  resetSyncSequenceForTesting,
  SessionSyncQueue,
  shouldAcceptIncomingContent,
  stripSequencePrefix,
} from './syncSequencer';
import { compareHistoryRecordsDesc } from '../storage/indexedDbAdapter';
import type { ReceivedStudyContent } from '../../types/companion';
import type { PracticeResultRecord } from '../../types/study';

function makeStudyContent(
  overrides: Partial<ReceivedStudyContent> & { id: string }
): ReceivedStudyContent {
  return {
    question: 'What is 2 + 2?',
    options: ['A. 3', 'B. 4', 'C. 5', 'D. 6'],
    correctOption: 'B',
    answer: 'B. 4',
    explanation: '2 + 2 equals 4.',
    confidence: 0.95,
    status: 'active',
    timestamp: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

test('nextSyncSequence is strictly monotonic even within the same millisecond or clock regressions', () => {
  resetSyncSequenceForTesting('sess-seq-test');
  const s1 = nextSyncSequence('sess-seq-test', 1_700_000_000_000);
  const s2 = nextSyncSequence('sess-seq-test', 1_700_000_000_000);
  const s3 = nextSyncSequence('sess-seq-test', 1_699_999_999_000);

  assert.ok(s2 > s1);
  assert.ok(s3 > s2);
  resetSyncSequenceForTesting('sess-seq-test');
});

test('encodeOrderedClientItemId and decodeOrderedClientItemId preserve sequence, occurredAt, and baseId', () => {
  const occurredAt = '2026-12-14T10:05:12.345Z';
  const encoded = encodeOrderedClientItemId('rec-abc-123', 1700000000001, occurredAt);
  const decoded = decodeOrderedClientItemId(encoded);

  assert.equal(decoded.sequence, 1700000000001);
  assert.equal(decoded.occurredAtIso, occurredAt);
  assert.equal(decoded.baseId, 'rec-abc-123');
  assert.equal(stripSequencePrefix(encoded), 'rec-abc-123');

  // Re-encoding strips previous seq prefix without double-wrapping
  const reEncoded = encodeOrderedClientItemId(encoded, 1700000000002, occurredAt);
  assert.equal(stripSequencePrefix(reEncoded), 'rec-abc-123');
});

test('compareStudyItemsChronologically sorts by sequence, occurredAt, serverCreatedAt, then id', () => {
  const item1 = makeStudyContent({
    id: 'row-2',
    sequence: 100,
    occurredAt: '2026-12-14T10:00:01.000Z',
    timestamp: '2026-12-14T10:00:01.000Z',
  });
  const item2 = makeStudyContent({
    id: 'row-1',
    sequence: 101,
    // Even if serverCreatedAt arrived slightly out of order, sequence wins
    serverCreatedAt: '2026-12-14T10:00:00.500Z',
    occurredAt: '2026-12-14T10:00:02.000Z',
    timestamp: '2026-12-14T10:00:02.000Z',
  });
  const item3 = makeStudyContent({
    id: 'row-3',
    sequence: 102,
    occurredAt: '2026-12-14T10:00:03.000Z',
    timestamp: '2026-12-14T10:00:03.000Z',
  });

  const shuffled = [item3, item1, item2];
  shuffled.sort(compareStudyItemsChronologically);
  assert.deepEqual(
    shuffled.map((i) => i.id),
    ['row-2', 'row-1', 'row-3']
  );
});

test('shouldAcceptIncomingContent rejects stale older updates, dedupes repeats, and allows newer or changed same-row updates', () => {
  const first = makeStudyContent({
    id: 'db-row-1',
    clientItemId: 'q-1',
    sequence: 200,
    question: 'Q1',
    answer: 'A',
  });

  assert.equal(shouldAcceptIncomingContent(null, first), true);

  // Older stale arrival rejected
  const stale = makeStudyContent({
    id: 'db-row-0',
    clientItemId: 'q-0',
    sequence: 150,
    question: 'Q0 (older)',
    answer: 'B',
  });
  assert.equal(shouldAcceptIncomingContent(first, stale), false);

  // Exact duplicate echo on same row rejected
  const exactEcho = makeStudyContent({
    id: 'db-row-1',
    clientItemId: 'q-1',
    sequence: 200,
    question: 'Q1',
    answer: 'A',
  });
  assert.equal(shouldAcceptIncomingContent(first, exactEcho), false);

  // Same row UPDATE with modified answer accepted
  const updatedRow = makeStudyContent({
    id: 'db-row-1',
    clientItemId: 'q-1',
    sequence: 200,
    question: 'Q1',
    answer: 'B',
  });
  assert.equal(shouldAcceptIncomingContent(first, updatedRow), true);

  // Revisiting an earlier question as a brand new event (new row id + higher sequence) accepted
  const revisited = makeStudyContent({
    id: 'db-row-2',
    clientItemId: 'q-1',
    sequence: 250,
    question: 'Q1',
    answer: 'A',
  });
  assert.equal(shouldAcceptIncomingContent(first, revisited), true);
});

test('SessionSyncQueue preserves strict FIFO order even when earlier publishes take longer than later ones', async () => {
  resetSyncSequenceForTesting('sess-fifo');
  const publishedOrder: string[] = [];

  const queue = new SessionSyncQueue({
    retryBaseDelayMs: 10,
    retryMaxDelayMs: 40,
    publishFn: async (_sessionId, content) => {
      // First item is intentionally slow (25ms); later items shouldn't overtake it
      const delay = content.question === 'First' ? 25 : 2;
      await new Promise((r) => setTimeout(r, delay));
      publishedOrder.push(content.question);
    },
  });

  queue.enqueue({
    sessionId: 'sess-fifo',
    content: makeStudyContent({ id: 'a1', question: 'First' }),
  });
  queue.enqueue({
    sessionId: 'sess-fifo',
    content: makeStudyContent({ id: 'a2', question: 'Second' }),
  });
  queue.enqueue({
    sessionId: 'sess-fifo',
    content: makeStudyContent({ id: 'a3', question: 'Third' }),
  });

  await queue.flush();
  assert.deepEqual(publishedOrder, ['First', 'Second', 'Third']);
  assert.equal(queue.getPendingCount('sess-fifo'), 0);
  resetSyncSequenceForTesting('sess-fifo');
});

test('SessionSyncQueue buffers while offline, retries transient failures in order, and flushes cleanly on recovery', async () => {
  resetSyncSequenceForTesting('sess-offline');
  let online = false;
  let transientFailures = 1;
  const published: string[] = [];

  const queue = new SessionSyncQueue({
    isOnlineFn: () => online,
    retryBaseDelayMs: 10,
    retryMaxDelayMs: 20,
    publishFn: async (_sessionId, content) => {
      if (transientFailures > 0) {
        transientFailures -= 1;
        throw new Error('Temporary network timeout');
      }
      published.push(content.question);
    },
  });

  queue.enqueue({
    sessionId: 'sess-offline',
    content: makeStudyContent({ id: 'o1', question: 'Queued 1' }),
  });
  queue.enqueue({
    sessionId: 'sess-offline',
    content: makeStudyContent({ id: 'o2', question: 'Queued 2' }),
  });

  await queue.flush();
  assert.deepEqual(published, []);
  assert.equal(queue.getPendingCount('sess-offline'), 2);

  // Restore connectivity; first attempt hits 1 transient failure, then retry finishes in order
  online = true;
  await queue.flush();
  await new Promise((r) => setTimeout(r, 60));
  await queue.flush();

  assert.deepEqual(published, ['Queued 1', 'Queued 2']);
  assert.equal(queue.getPendingCount('sess-offline'), 0);
  resetSyncSequenceForTesting('sess-offline');
});

test('SessionSyncQueue coalesces consecutive identical idle alerts and clears session on terminal error', async () => {
  resetSyncSequenceForTesting('sess-idle');
  let online = false;
  const published: string[] = [];

  const queue = new SessionSyncQueue({
    isOnlineFn: () => online,
    retryBaseDelayMs: 10,
    publishFn: async (_sessionId, content) => {
      if (content.question === 'TRIGGER_AUTH_ERR') {
        const err = Object.assign(new Error('Auth expired'), { code: 'AUTH_REQUIRED', needsAuth: true });
        throw err;
      }
      published.push(`${content.status}:${content.question}`);
    },
  });

  queue.enqueue({
    sessionId: 'sess-idle',
    content: makeStudyContent({ id: 'i1', status: 'idle', question: 'Camera paused', answer: 'Waiting' }),
  });
  queue.enqueue({
    sessionId: 'sess-idle',
    content: makeStudyContent({ id: 'i2', status: 'idle', question: 'Camera paused', answer: 'Waiting' }),
  });
  // Only 1 idle item should remain in queue due to tail coalescing
  assert.equal(queue.getPendingCount('sess-idle'), 1);

  online = true;
  await queue.flush();
  assert.deepEqual(published, ['idle:Camera paused']);

  let errorTriggered = false;
  queue.enqueue({
    sessionId: 'sess-idle',
    content: makeStudyContent({ id: 'e1', question: 'TRIGGER_AUTH_ERR' }),
    onError: () => {
      errorTriggered = true;
    },
  });
  queue.enqueue({
    sessionId: 'sess-idle',
    content: makeStudyContent({ id: 'e2', question: 'Should be cleared too' }),
  });

  await queue.flush();
  assert.equal(errorTriggered, true);
  assert.equal(queue.getPendingCount('sess-idle'), 0);
  resetSyncSequenceForTesting('sess-idle');
});

test('compareHistoryRecordsDesc orders newest timestamps first with deterministic ID tie-breaker', () => {
  const makeRec = (id: string, timestamp: string): PracticeResultRecord => ({
    id,
    fingerprint: `fp-${id}`,
    question: `Q ${id}`,
    options: [],
    correctOption: 'N/A',
    answer: 'A',
    explanation: 'E',
    confidence: 0.9,
    processingDurationMs: 100,
    timestamp,
  });

  const older = makeRec('rec-1', '2026-12-14T10:00:00.000Z');
  const newer = makeRec('rec-2', '2026-12-14T10:00:01.000Z');
  const sameTsA = makeRec('rec-a', '2026-12-14T10:00:02.000Z');
  const sameTsZ = makeRec('rec-z', '2026-12-14T10:00:02.000Z');

  const sorted = [older, sameTsA, newer, sameTsZ].sort(compareHistoryRecordsDesc);
  assert.deepEqual(
    sorted.map((r) => r.id),
    ['rec-z', 'rec-a', 'rec-2', 'rec-1']
  );
});

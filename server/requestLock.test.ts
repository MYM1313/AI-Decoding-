import assert from 'node:assert/strict';
import test from 'node:test';
import type { AnalyzeResponsePayload } from './naraRouterService.ts';
import { executeAnalyzePracticeRequest } from './practiceHandler.ts';
import {
  isCacheableCompletedAnalysis,
  PracticeRequestLockManager,
  resolveServerRequestFingerprint,
} from './requestLock.ts';

function makeSolvedPayload(overrides: Partial<AnalyzeResponsePayload> = {}): AnalyzeResponsePayload {
  return {
    hasQuestion: true,
    question: 'What is 15 + 27?',
    options: ['A. 32', 'B. 42', 'C. 48', 'D. 52'],
    correctOption: 'B',
    answer: '42',
    explanation: '15 + 27 equals 42.',
    confidence: 0.96,
    ambiguity: '',
    isIncomplete: false,
    ...overrides,
  };
}

test('resolveServerRequestFingerprint canonicalizes formatting and numbering into identical lock keys', () => {
  const a = resolveServerRequestFingerprint({
    question: '1. What is 2 + 2?',
    options: ['A. 3', 'B. 4', 'C. 5'],
  });
  const b = resolveServerRequestFingerprint({
    question: 'Q1:  What is  2+2  ',
    options: ['(a) 3', '2) 4', 'c. 5'],
  });

  assert.equal(a.isImageRequest, false);
  assert.equal(a.textFingerprint, b.textFingerprint);
  assert.equal(a.lockKey, b.lockKey);

  // Visual-reference questions must NOT cross-match purely by text
  const visual = resolveServerRequestFingerprint({
    question: 'According to the graph shown above, what is the slope?',
    options: ['A. 1', 'B. 2'],
    imageBase64: Buffer.from('frame-a').toString('base64'),
    mimeType: 'image/jpeg',
    ocrConfidence: 0.9,
  });
  assert.equal(visual.allowsTextCrossMatch, false);
  assert.equal(visual.lockKey.startsWith('img:'), true);

  // Clear OCR non-visual image frames share a vision_q key with equivalent text
  const visionTextKey = resolveServerRequestFingerprint({
    question: 'What is the capital city of France?',
    options: ['A. Berlin', 'B. Paris', 'C. Rome'],
    imageBase64: Buffer.from('frame-1').toString('base64'),
    mimeType: 'image/jpeg',
    ocrConfidence: 0.91,
  });
  const visionTextKeyDiffFrame = resolveServerRequestFingerprint({
    question: 'Q2. What is the capital city of France',
    options: ['(a) Berlin', '(b) Paris', '(c) Rome'],
    imageBase64: Buffer.from('frame-2-slightly-different-pixels').toString('base64'),
    mimeType: 'image/jpeg',
    ocrConfidence: 0.87,
  });
  assert.equal(visionTextKey.lockKey.startsWith('vision_q:'), true);
  assert.equal(visionTextKey.lockKey, visionTextKeyDiffFrame.lockKey);
});

test('PracticeRequestLockManager coalesces concurrent identical requests into a single AI execution and caches completed results', async () => {
  const lock = new PracticeRequestLockManager({ ttlMs: 60_000 });
  let callCount = 0;

  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const analyzerFn = async () => {
    callCount += 1;
    await gate;
    return makeSolvedPayload();
  };

  // Two concurrent identical requests arrive at the same time (different option formatting)
  const p1 = executeAnalyzePracticeRequest(
    {
      question: '1. What is 15 + 27?',
      options: ['A. 32', 'B. 42', 'C. 48', 'D. 52'],
    },
    undefined,
    undefined,
    { analyzerFn, lockManager: lock }
  );
  const p2 = executeAnalyzePracticeRequest(
    {
      question: 'Q1: What is 15+27',
      options: ['1) 32', '2) 42', '3) 48', '4) 52'],
    },
    undefined,
    undefined,
    { analyzerFn, lockManager: lock }
  );

  // Release the upstream call
  await new Promise((r) => setTimeout(r, 15));
  releaseFirst();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(callCount, 1);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.headers?.['X-Request-Lock-Role'], 'leader');
  assert.equal(r1.headers?.['X-Request-Deduplicated'], 'false');
  assert.equal(r2.headers?.['X-Request-Lock-Role'], 'coalesced');
  assert.equal(r2.headers?.['X-Request-Deduplicated'], 'true');
  assert.equal(
    r1.headers?.['X-Question-Fingerprint'],
    r2.headers?.['X-Question-Fingerprint']
  );

  // Subsequent unchanged or minor OCR-varied request hits completed cache with 0 upstream calls
  const r3 = await executeAnalyzePracticeRequest(
    {
      question: 'What is 15 + 27?',
      options: ['A. 32', 'B. 42', 'C. 48', 'D. 52'],
    },
    undefined,
    undefined,
    { analyzerFn, lockManager: lock }
  );
  assert.equal(callCount, 1);
  assert.equal(r3.status, 200);
  assert.equal(r3.headers?.['X-Request-Lock-Role'], 'cache-hit');
  assert.equal(r3.headers?.['X-Request-Deduplicated'], 'true');

  // Genuinely different question (15 + 28 instead of 15 + 27) executes freshly
  const r4 = await executeAnalyzePracticeRequest(
    {
      question: 'What is 15 + 28?',
      options: ['A. 32', 'B. 43', 'C. 48', 'D. 52'],
    },
    undefined,
    undefined,
    {
      analyzerFn: async () => {
        callCount += 1;
        return makeSolvedPayload({
          question: 'What is 15 + 28?',
          options: ['A. 32', 'B. 43', 'C. 48', 'D. 52'],
          answer: '43',
        });
      },
      lockManager: lock,
    }
  );
  assert.equal(callCount, 2);
  assert.equal(r4.headers?.['X-Request-Lock-Role'], 'leader');
  assert.notEqual(
    r4.headers?.['X-Question-Fingerprint'],
    r1.headers?.['X-Question-Fingerprint']
  );
});

test('PracticeRequestLockManager detects equivalent minor OCR typos and does not cancel active subscribers when one caller aborts', async () => {
  const lock = new PracticeRequestLockManager({ ttlMs: 60_000 });
  let upstreamAborted = false;
  let executions = 0;

  let finish!: () => void;
  const barrier = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const c1 = new AbortController();
  const c2 = new AbortController();

  const p1 = lock.runWithLock(
    {
      question: 'Which planet in our solar system has prominent rings?',
      options: ['A. Mars', 'B. Saturn', 'C. Venus'],
    },
    async (sharedSignal) => {
      executions += 1;
      sharedSignal.addEventListener('abort', () => {
        upstreamAborted = true;
      });
      await barrier;
      return makeSolvedPayload({
        question: 'Which planet in our solar system has prominent rings?',
        options: ['A. Mars', 'B. Saturn', 'C. Venus'],
        correctOption: 'B',
        answer: 'Saturn',
      });
    },
    c1.signal
  );

  const p2 = lock.runWithLock(
    {
      question: 'Which planet in our solar system has prominent rings?',
      options: ['A. Mars', 'B. Saturn', 'C. Venus'],
    },
    async () => {
      executions += 1;
      return makeSolvedPayload();
    },
    c2.signal
  );

  // Abort caller 1 while caller 2 is still awaiting
  c1.abort();
  await assert.rejects(p1, (err: Error & { code?: string }) => err.code === 'CLIENT_CANCELLED');
  assert.equal(upstreamAborted, false);

  finish();
  const res2 = await p2;
  assert.equal(executions, 1);
  assert.equal(res2.lockRole, 'coalesced');
  assert.equal(res2.result.answer, 'Saturn');

  // Minor 1-char OCR typo on completed text reuses cached result via equivalent-question check
  const ocrTypoRes = await lock.runWithLock(
    {
      question: 'Which planct in our solar system has prominent rings?',
      options: ['A. Mars', 'B. Saturn', 'C. Venus'],
    },
    async () => {
      executions += 1;
      return makeSolvedPayload();
    }
  );
  assert.equal(executions, 1);
  assert.equal(ocrTypoRes.lockRole, 'cache-hit');
  assert.equal(ocrTypoRes.result.answer, 'Saturn');
});

test('Incomplete, unreadable, or abstained answers are not cached so retries execute cleanly', async () => {
  assert.equal(isCacheableCompletedAnalysis(makeSolvedPayload()), true);
  assert.equal(isCacheableCompletedAnalysis(makeSolvedPayload({ hasQuestion: false })), false);
  assert.equal(isCacheableCompletedAnalysis(makeSolvedPayload({ isIncomplete: true })), false);
  assert.equal(
    isCacheableCompletedAnalysis(
      makeSolvedPayload({
        verification: {
          complexity: 'simple',
          checksPerformed: ['context-check'],
          verified: false,
          abstained: true,
          inputClassification: 'requires-unavailable-context',
        },
      })
    ),
    false
  );

  const lock = new PracticeRequestLockManager();
  let calls = 0;

  const first = await lock.runWithLock(
    { question: 'Solve 3x + 5 = 20' },
    async () => {
      calls += 1;
      return makeSolvedPayload({
        question: 'Solve 3x + 5 = 20',
        isIncomplete: true,
        answer: 'Unknown',
      });
    }
  );
  assert.equal(first.lockRole, 'leader');

  const second = await lock.runWithLock(
    { question: 'Solve 3x + 5 = 20' },
    async () => {
      calls += 1;
      return makeSolvedPayload({
        question: 'Solve 3x + 5 = 20',
        isIncomplete: false,
        answer: 'x = 5',
      });
    }
  );
  assert.equal(calls, 2);
  assert.equal(second.lockRole, 'leader');
  assert.equal(second.result.answer, 'x = 5');

  const third = await lock.runWithLock(
    { question: 'Solve 3x + 5 = 20' },
    async () => {
      calls += 1;
      return makeSolvedPayload();
    }
  );
  assert.equal(calls, 2);
  assert.equal(third.lockRole, 'cache-hit');
});

test('image frames with OCR jitter or low confidence coalesce to 1 call; next question sends 2nd call', async () => {
  const lock = new PracticeRequestLockManager({ ttlMs: 60_000 });
  let calls = 0;
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const p1 = lock.runWithLock(
    {
      question: 'Which gas do plants absorb during photosynthesis?',
      options: ['A. Oxygen', 'B. Carbon dioxide'],
      imageBase64: Buffer.from('frame-noise-1').toString('base64'),
      mimeType: 'image/jpeg',
      ocrConfidence: 0.42,
    },
    async () => {
      calls += 1;
      await gate;
      return makeSolvedPayload({
        question: 'Which gas do plants absorb during photosynthesis?',
        options: ['A. Oxygen', 'B. Carbon dioxide'],
        correctOption: 'B',
        answer: 'Carbon dioxide',
      });
    }
  );

  // Concurrent slightly OCR-jittered frame with different JPEG bytes must coalesce
  const p2 = lock.runWithLock(
    {
      question: 'Which gas do plants absorb during photosynthesls?',
      options: ['A. Oxygen', 'B. Carbon dioxide'],
      imageBase64: Buffer.from('frame-noise-2-different-bytes').toString('base64'),
      mimeType: 'image/jpeg',
      ocrConfidence: 0.48,
    },
    async () => {
      calls += 1;
      return makeSolvedPayload();
    }
  );

  await new Promise((r) => setTimeout(r, 10));
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.equal(r1.lockRole, 'leader');
  assert.equal(r2.lockRole, 'coalesced');
  assert.equal(r2.result.answer, 'Carbon dioxide');

  // Repeating the same image question after completion hits cache (still 1 call)
  const r3 = await lock.runWithLock(
    {
      question: 'Which gas do plants absorb during photosynthesis?',
      options: ['A. Oxygen', 'B. Carbon dioxide'],
      imageBase64: Buffer.from('frame-noise-3').toString('base64'),
      mimeType: 'image/jpeg',
      ocrConfidence: 0.5,
    },
    async () => {
      calls += 1;
      return makeSolvedPayload();
    }
  );
  assert.equal(calls, 1);
  assert.equal(r3.lockRole, 'cache-hit');

  // Changing to a genuinely new question triggers the 2nd call
  const r4 = await lock.runWithLock(
    {
      question: 'What is the boiling point of water at sea level?',
      options: ['A. 90 C', 'B. 100 C'],
      imageBase64: Buffer.from('frame-q2').toString('base64'),
      mimeType: 'image/jpeg',
      ocrConfidence: 0.85,
    },
    async () => {
      calls += 1;
      return makeSolvedPayload({
        question: 'What is the boiling point of water at sea level?',
        options: ['A. 90 C', 'B. 100 C'],
        correctOption: 'B',
        answer: '100 C',
      });
    }
  );
  assert.equal(calls, 2);
  assert.equal(r4.lockRole, 'leader');
});

test('image-only frames with different JPEG bytes lock onto the first canonical answer and never flip A -> B', async () => {
  const lock = new PracticeRequestLockManager({ ttlMs: 60_000 });
  let calls = 0;

  // Frame 1 has NO OCR text (pure Crop Division / Vision mode) -> AI returns Option B ("an")
  const first = await lock.runWithLock(
    {
      imageBase64: Buffer.from('jpeg-frame-timer-1957').toString('base64'),
      mimeType: 'image/jpeg',
    },
    async () => {
      calls += 1;
      return makeSolvedPayload({
        question: 'Question 2: He is ____ honorable person who always speaks the truth.',
        options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
        correctOption: 'B',
        answer: 'an',
      });
    }
  );
  assert.equal(calls, 1);
  assert.equal(first.result.correctOption, 'B');
  assert.equal(first.result.answer, 'an');

  // Frame 2 has completely different JPEG bytes (e.g. timer tick) and AI tries to flip to Option A ("a")
  const second = await lock.runWithLock(
    {
      imageBase64: Buffer.from('jpeg-frame-timer-1952-different-bytes').toString('base64'),
      mimeType: 'image/jpeg',
    },
    async () => {
      calls += 1;
      return makeSolvedPayload({
        question: 'Q2: He is ___ honorable person who always speaks the truth.',
        options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
        correctOption: 'A',
        answer: 'a',
      });
    }
  );
  assert.equal(calls, 2);
  // Post-AI canonical lock MUST keep Option B ("an"), never flipping to A ("a")
  assert.equal(second.result.correctOption, 'B');
  assert.equal(second.result.answer, 'an');

  // Frame 3 repeating Frame 2's exact bytes now hits cache immediately (still 2 calls)
  const third = await lock.runWithLock(
    {
      imageBase64: Buffer.from('jpeg-frame-timer-1952-different-bytes').toString('base64'),
      mimeType: 'image/jpeg',
    },
    async () => {
      calls += 1;
      return makeSolvedPayload({ correctOption: 'C', answer: 'the' });
    }
  );
  assert.equal(calls, 2);
  assert.equal(third.lockRole, 'cache-hit');
  assert.equal(third.result.correctOption, 'B');
});



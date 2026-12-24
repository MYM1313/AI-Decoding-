import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SolvingTimer } from '../components/SolvingTimer.tsx';
import type { PracticeResultRecord } from '../types/study.ts';
import { buildCompanionStudyPayload } from './companionAlerts.ts';
import {
  areDistinctPracticeQuestions,
  areQuestionsEquivalent,
  computeContentFingerprint,
} from './mcqParser.ts';
import {
  clearQuestionSessionState,
  completeQuestionSession,
  createEmptyQuestionSessionState,
  findCompletedQuestion,
  isQuestionCompleted,
  loadQuestionSessionState,
  QUESTION_SESSION_STORAGE_KEY,
  saveQuestionSessionState,
} from './questionSessionStore.ts';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function makeRecord(overrides: Partial<PracticeResultRecord> = {}): PracticeResultRecord {
  const question = overrides.question ?? 'What is the capital of France?';
  const options = overrides.options ?? ['A. Berlin', 'B. Paris', 'C. Rome', 'D. Madrid'];
  return {
    id: overrides.id ?? 'q-101',
    fingerprint: overrides.fingerprint ?? computeContentFingerprint(question, options),
    question,
    recognizedText: `${question}\n${options.join('\n')}`,
    sourceMode: 'ocr-text',
    options,
    correctOption: 'B',
    answer: 'Paris',
    explanation: 'Paris is the capital of France.',
    confidence: 0.96,
    processingDurationMs: 420,
    timestamp: overrides.timestamp ?? '2026-12-16T10:00:00.000Z',
    ...overrides,
  };
}

test('computeContentFingerprint and equivalence ignore numbering, whitespace, option labels, and minor OCR noise', () => {
  const fpA = computeContentFingerprint('1. Solve: 2 + 2 = ?', ['A. 3', 'B. 4', 'C. 5']);
  const fpB = computeContentFingerprint('Q1: Solve 2+2', ['(a) 3', '2) 4', 'c. 5']);
  const fpC = computeContentFingerprint('Question 1. Solve:   2 + 2', ['Option A: 3', 'Option B: 4', 'Option C: 5']);

  assert.equal(fpA, fpB);
  assert.equal(fpA, fpC);

  // Minor OCR character typo on an otherwise identical non-math question
  assert.equal(
    areQuestionsEquivalent(
      {
        question: 'Which planet in our solar system is called the Red Planet?',
        options: ['A. Venus', 'B. Mars', 'C. Jupiter'],
      },
      {
        question: 'Which planct in our solar system is called the Red Planet',
        options: ['1) Venus', '2) Mars', '3) Jupiter'],
      }
    ),
    true
  );

  // Genuinely distinct questions must NEVER match as equivalent
  assert.equal(
    areDistinctPracticeQuestions(
      { question: 'Solve 2 + 2 = ?', options: ['A. 3', 'B. 4'] },
      { question: 'Solve 2 + 3 = ?', options: ['A. 4', 'B. 5'] }
    ),
    true
  );
  assert.equal(
    areDistinctPracticeQuestions(
      { question: 'Solve x = -3', options: [] },
      { question: 'Solve x = 3', options: [] }
    ),
    true
  );
  assert.equal(
    areDistinctPracticeQuestions(
      {
        question: 'Which of the following is a mammal?',
        options: ['A. Whale', 'B. Shark'],
      },
      {
        question: 'Which of the following is NOT a mammal?',
        options: ['A. Whale', 'B. Shark'],
      }
    ),
    true
  );
});

test('questionSessionStore preserves completed question ID, answer, and countdown timer across reloads without resetting', () => {
  const storage = createMemoryStorage();
  const startedAt = '2026-12-16T10:00:00.000Z';

  // 1. Process Question 1 once
  const initialState = createEmptyQuestionSessionState();
  const q1Record = makeRecord({
    id: 'q1-original-id',
    question: 'What is the chemical symbol for Gold?',
    options: ['A. Gd', 'B. Au', 'C. Ag', 'D. Go'],
    correctOption: 'B',
    answer: 'Au',
    timestamp: startedAt,
    estimatedDurationSeconds: 24,
    countdownStartedAt: startedAt,
    savedImageDataUrl: 'data:image/jpeg;base64,huge-image-payload',
  });

  const firstOutcome = completeQuestionSession(initialState, q1Record, { nowIso: startedAt });
  assert.equal(firstOutcome.isNewQuestion, true);
  assert.equal(firstOutcome.timerReset, true);
  assert.equal(firstOutcome.preservedResult.id, 'q1-original-id');
  assert.equal(firstOutcome.preservedResult.estimatedDurationSeconds, 24);
  assert.equal(firstOutcome.preservedResult.countdownStartedAt, startedAt);

  saveQuestionSessionState(firstOutcome.state, storage);

  // Saved storage strips large base64 images
  const rawStored = storage.getItem(QUESTION_SESSION_STORAGE_KEY);
  assert.ok(rawStored);
  assert.equal(rawStored.includes('huge-image-payload'), false);

  // 2. Simulate browser refresh & network recovery
  const reloaded = loadQuestionSessionState(storage);
  assert.equal(reloaded.activeFingerprint, firstOutcome.entry.fingerprint);
  assert.equal(reloaded.activeEntry?.questionId, 'q1-original-id');
  assert.equal(reloaded.activeEntry?.estimatedDurationSeconds, 24);
  assert.equal(reloaded.activeEntry?.countdownStartedAt, startedAt);
  assert.equal(
    isQuestionCompleted(reloaded, {
      question: '1. What is the chemical symbol for Gold',
      options: ['(a) Gd', '(b) Au', '(c) Ag', '(d) Go'],
    }),
    true
  );

  // 3. Re-processing identical/OCR-varied Q1 later must NOT create duplicate result or reset timer
  const duplicateQ1 = makeRecord({
    id: 'q1-new-duplicate-id',
    question: 'Q1: What is the chemical symbol for Gold?',
    options: ['1) Gd', '2) Au', '3) Ag', '4) Go'],
    timestamp: '2026-12-16T10:05:00.000Z',
    estimatedDurationSeconds: 99,
    countdownStartedAt: '2026-12-16T10:05:00.000Z',
  });
  const dupOutcome = completeQuestionSession(reloaded, duplicateQ1, {
    nowIso: '2026-12-16T10:05:00.000Z',
  });
  assert.equal(dupOutcome.isNewQuestion, false);
  assert.equal(dupOutcome.timerReset, false);
  assert.equal(dupOutcome.preservedResult.id, 'q1-original-id');
  assert.equal(dupOutcome.preservedResult.estimatedDurationSeconds, 24);
  assert.equal(dupOutcome.preservedResult.countdownStartedAt, startedAt);

  // 4. Genuinely new Question 2 starts a fresh session and fresh countdown timer
  const q2StartedAt = '2026-12-16T10:06:00.000Z';
  const q2Record = makeRecord({
    id: 'q2-fresh-id',
    question: 'Solve for x: 4x - 8 = 12',
    options: ['A. 3', 'B. 4', 'C. 5', 'D. 6'],
    correctOption: 'C',
    answer: '5',
    timestamp: q2StartedAt,
    estimatedDurationSeconds: 35,
    countdownStartedAt: q2StartedAt,
  });

  const q2Outcome = completeQuestionSession(dupOutcome.state, q2Record, { nowIso: q2StartedAt });
  assert.equal(q2Outcome.isNewQuestion, true);
  assert.equal(q2Outcome.timerReset, true);
  assert.equal(q2Outcome.preservedResult.id, 'q2-fresh-id');
  assert.equal(q2Outcome.preservedResult.countdownStartedAt, q2StartedAt);
  assert.equal(q2Outcome.state.activeFingerprint, q2Outcome.entry.fingerprint);

  // Q1 remains marked completed even after Q2 becomes active
  const q1Lookup = findCompletedQuestion(q2Outcome.state, {
    question: 'What is the chemical symbol for Gold?',
    options: ['A. Gd', 'B. Au', 'C. Ag', 'D. Go'],
  });
  assert.ok(q1Lookup);
  assert.equal(q1Lookup.entry.questionId, 'q1-original-id');
  assert.equal(q1Lookup.entry.countdownStartedAt, startedAt);

  clearQuestionSessionState(storage);
  assert.equal(loadQuestionSessionState(storage).activeEntry, null);
});

test('buildCompanionStudyPayload and SolvingTimer preserve wall-clock countdown across refreshes and retries', () => {
  const startedAtIso = new Date(Date.now() - 8000).toISOString();
  const record = makeRecord({
    id: 'timer-check-1',
    question: 'Which gas makes up most of Earth atmosphere?',
    options: ['A. Oxygen', 'B. Nitrogen', 'C. Argon', 'D. Carbon dioxide'],
    correctOption: 'B',
    answer: 'Nitrogen',
    timestamp: startedAtIso,
    estimatedDurationSeconds: 30,
    countdownStartedAt: startedAtIso,
  });

  const payload = buildCompanionStudyPayload(record);
  assert.equal(payload.estimatedDurationSeconds, 30);
  assert.equal(payload.countdownStartedAt, startedAtIso);

  const html = renderToStaticMarkup(
    React.createElement(SolvingTimer, {
      questionText: payload.question,
      optionsCount: payload.options.length,
      questionFingerprint: record.fingerprint,
      initialDurationSeconds: payload.estimatedDurationSeconds,
      countdownStartedAt: payload.countdownStartedAt,
    })
  );

  // Estimated stays 00:30, while remaining countdown reflects ~8s elapsed (~00:22 or 00:21), NOT reset to 00:30
  assert.equal(html.includes('Estimated Solving Time: 00:30'), true);
  const match = /data-testid="solving-countdown-value"[^>]*>(\d{2}:\d{2})</.exec(html);
  assert.ok(match, 'Expected countdown value to render');
  assert.notEqual(match[1], '00:30');
});

test('watermark stamps, ticking timers, blank-length jitter, and reordered identical options never flip an answered question', () => {
  // Same question with different blank length, portal timer, saved timestamp, and stray 10-digit stamp
  assert.equal(
    areDistinctPracticeQuestions(
      {
        question: 'Question 2: He is ____ honorable person who always speaks the truth. 4521624632 00:19:57',
        options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
      },
      {
        question: 'Q2\nHe is ___ honorable person who always speaks the truth. 4521624631 00:19:52',
        options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
      }
    ),
    false
  );

  // Same question with options read in a different order across Vision frames must still match
  assert.equal(
    areDistinctPracticeQuestions(
      {
        question: 'Question 2: He is ____ honorable person who always speaks the truth.',
        options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
      },
      {
        question: 'Question 2: He is ____ honorable person who always speaks the truth.',
        options: ['A. an', 'B. a', 'C. No article needed', 'D. the'],
      }
    ),
    false
  );

  // Once Option B is locked, a second conflicting Option A response for the reordered/noisy scan MUST preserve Option B
  const initial = createEmptyQuestionSessionState();
  const locked = completeQuestionSession(
    initial,
    makeRecord({
      id: 'q2-locked',
      question: 'Question 2: He is ____ honorable person who always speaks the truth.',
      options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
      correctOption: 'B',
      answer: 'an',
    })
  );
  const conflicting = completeQuestionSession(
    locked.state,
    makeRecord({
      id: 'q2-flipped',
      question: 'Q2: He is ___ honorable person who always speaks the truth. 4521624631',
      options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
      correctOption: 'A',
      answer: 'a',
    })
  );
  assert.equal(conflicting.isNewQuestion, false);
  assert.equal(conflicting.preservedResult.correctOption, 'B');
  assert.equal(conflicting.preservedResult.answer, 'an');
});


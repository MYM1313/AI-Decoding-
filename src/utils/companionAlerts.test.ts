import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompanionStudyPayload,
  buildCompanionVisibilityAlert,
  CompanionAlertThrottler,
  extractMultiQuestionItems,
  isMatchingCorrectOption,
  parseCompanionContentMeta,
  resolveAlignedCorrectOption,
  sortOptionsChronologically,
} from './companionAlerts';
import type { PracticeResultRecord } from '../types/study';

test('isMatchingCorrectOption highlights both letter-prefixed and unprefixed options accurately', () => {
  assert.equal(isMatchingCorrectOption('B. 4', 1, 'B', '4'), true);
  assert.equal(isMatchingCorrectOption('B. Mercury', 1, 'B. Mercury', 'Mercury'), true);
  assert.equal(isMatchingCorrectOption('(B) Mercury', 1, 'Option B', 'Mercury'), true);
  assert.equal(isMatchingCorrectOption('4', 1, 'B', '4'), true);
  assert.equal(isMatchingCorrectOption('2', 0, 'B', '4'), false);
  assert.equal(isMatchingCorrectOption('A. 4', 0, 'B', '4'), false);
});

test('buildCompanionStudyPayload encodes incomplete/blurry warnings and parseCompanionContentMeta extracts them cleanly', () => {
  const record: PracticeResultRecord = {
    id: 'item-1',
    fingerprint: 'fp-1',
    question: 'What is 5 * ? = 25?',
    options: ['A. 4', 'B. 5'],
    correctOption: 'B',
    answer: '5 (probable)',
    explanation: 'Incomplete or blurry question — possible calculated answer: 25 / 5 = 5.',
    confidence: 0.48,
    ambiguity: 'Second operand was blurred in the scan region.',
    isIncomplete: true,
    processingDurationMs: 900,
    timestamp: '2026-12-13T10:00:00.000Z',
  };

  const synced = buildCompanionStudyPayload(record);
  assert.equal(synced.status, 'active');

  // Simulate DB round-trip where only synced_study_items columns exist
  const dbRoundTrip = {
    id: synced.id,
    question: synced.question,
    options: synced.options,
    correctOption: synced.correctOption,
    answer: synced.answer,
    explanation: synced.explanation,
    confidence: synced.confidence,
    timestamp: synced.timestamp,
    status: synced.status,
  };

  const meta = parseCompanionContentMeta(dbRoundTrip);
  assert.equal(meta.kind, 'incomplete-answer');
  assert.match(meta.warningTitle ?? '', /Incomplete or Blurry/i);
  assert.equal(meta.warningDetail, 'Second operand was blurred in the scan region.');
  assert.equal(
    meta.cleanedExplanation,
    'Incomplete or blurry question — possible calculated answer: 25 / 5 = 5.'
  );
});

test('buildCompanionVisibilityAlert creates idle ALERT payload parsed as visibility-alert', () => {
  const alert = buildCompanionVisibilityAlert({
    category: 'lens-fog-or-blur',
    title: 'Camera Lens Fogged or Too Blurry',
    message: 'Your question is not visible. Wipe the lens or move to the next question.',
    guidance: 'Detected fog or heavy blur across the scan region.',
    timestamp: '2026-12-13T10:05:00.000Z',
  });

  assert.equal(alert.status, 'idle');
  assert.equal(alert.correctOption, 'ALERT');

  const meta = parseCompanionContentMeta(alert);
  assert.equal(meta.kind, 'visibility-alert');
  assert.equal(meta.alertCategory, 'lens-fog-or-blur');
  assert.match(meta.warningDetail ?? '', /move to the next question/i);
  assert.match(meta.cleanedExplanation, /Detected fog or heavy blur/i);
});

test('CompanionAlertThrottler deduplicates repeated alerts within cooldown and resets after valid answer', () => {
  const throttler = new CompanionAlertThrottler(8000);

  assert.equal(throttler.shouldEmit('blank-or-dark', 'Dark frame', 1000), true);
  assert.equal(throttler.shouldEmit('blank-or-dark', 'Dark frame', 3000), false);
  assert.equal(throttler.shouldEmit('lens-fog-or-blur', 'Fogged', 3500), true);
  assert.equal(throttler.shouldEmit('lens-fog-or-blur', 'Fogged', 12000), true);

  throttler.markResultSynced();
  assert.equal(throttler.shouldEmit('lens-fog-or-blur', 'Fogged', 12500), true);
});

test('buildCompanionStudyPayload and extractMultiQuestionItems preserve two solved questions across DB round-trip', () => {
  const multiRecord: PracticeResultRecord = {
    id: 'multi-1',
    fingerprint: 'fp-multi',
    question: 'Q1. Capital of France?\n\nQ2. 2 + 2 = ?',
    options: ['[Q1] A. Rome', '[Q1] B. Paris', '[Q2] A. 3', '[Q2] B. 4'],
    correctOption: '1: B | 2: B',
    answer: 'Q1: Paris | Q2: 4',
    explanation: 'Question 1: Paris is capital.\n\nQuestion 2: 2+2=4.',
    confidence: 0.96,
    items: [
      {
        question: 'Capital of France?',
        options: ['A. Rome', 'B. Paris'],
        correctOption: 'B',
        answer: 'Paris',
        explanation: 'Paris is capital.',
      },
      {
        question: '2 + 2 = ?',
        options: ['A. 3', 'B. 4'],
        correctOption: 'B',
        answer: '4',
        explanation: '2+2=4.',
      },
    ],
    processingDurationMs: 1100,
    timestamp: '2026-12-13T11:00:00.000Z',
  };

  const payload = buildCompanionStudyPayload(multiRecord);
  const dbRow = {
    id: payload.id,
    question: payload.question,
    options: payload.options,
    correctOption: payload.correctOption,
    answer: payload.answer,
    explanation: payload.explanation,
    confidence: payload.confidence,
    timestamp: payload.timestamp,
    status: payload.status,
  };
  const meta = parseCompanionContentMeta(dbRow);
  const items = extractMultiQuestionItems(dbRow, meta.cleanedExplanation);

  assert.ok(items);
  assert.equal(items!.length, 2);
  assert.equal(items![0].correctOption, 'B');
  assert.equal(items![0].answer, 'Paris');
  assert.deepEqual(items![0].options, ['A. Rome', 'B. Paris']);
  assert.equal(items![1].correctOption, 'B');
  assert.equal(items![1].answer, '4');
});

test('sortOptionsChronologically and resolveAlignedCorrectOption keep desktop A-D order and align C option accurately', () => {
  const scrambled = ['A. Alpha', 'C. This can be true', 'B. Beta', 'D. Delta'];
  const sorted = sortOptionsChronologically(scrambled);
  assert.deepEqual(sorted, ['A. Alpha', 'B. Beta', 'C. This can be true', 'D. Delta']);

  const aligned = resolveAlignedCorrectOption(sorted, 'B', 'This can be true');
  assert.equal(aligned, 'C');
});


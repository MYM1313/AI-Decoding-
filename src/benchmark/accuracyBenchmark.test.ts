import test from 'node:test';
import assert from 'node:assert/strict';
import { runAccuracyBenchmark } from './accuracyMetrics';
import {
  tryEvaluatePureMathOrLinearEquation,
  verifyPracticeAnalysis,
  reconcileSourceOptions,
} from '../../server/practiceVerifier';
import {
  areDistinctPracticeQuestions,
  parseMcqFromOcr,
} from '../utils/mcqParser';
import {
  isMatchingCorrectOption,
  parseCompanionContentMeta,
  resolveAlignedCorrectOption,
} from '../utils/companionAlerts';
import type { ReceivedStudyContent } from '../types/companion';

test('authorized practice benchmark passes all extraction, interpretation, calculation, label, verification, and calibration checks', () => {
  const report = runAccuracyBenchmark();
  assert.deepEqual(report.failures, []);
  assert.equal(report.inputExtractionAccuracy, 100);
  assert.equal(report.interpretationAccuracy, 100);
  assert.equal(report.answerCorrectness, 100);
  assert.equal(report.optionLabelConsistency, 100);
  assert.equal(report.verificationSuccessRate, 100);
  assert.equal(report.falseConfidenceRate, 0);
});

test('tryEvaluatePureMathOrLinearEquation solves order of operations, percentages, and linear equations accurately', () => {
  assert.equal(tryEvaluatePureMathOrLinearEquation('What is 15 + 4 * 3?')?.value, 27);
  assert.equal(tryEvaluatePureMathOrLinearEquation('Evaluate (18 - 6) / 3 + 2^3')?.value, 12);
  assert.equal(tryEvaluatePureMathOrLinearEquation('Find 25% of 80')?.value, 20);
  assert.equal(tryEvaluatePureMathOrLinearEquation('Solve for x: 3x - 7 = 11')?.value, 6);
  assert.equal(tryEvaluatePureMathOrLinearEquation('Find x when 2x + 4 = 12')?.value, 4);
  // Ignores non-linear or multi-variable prose questions safely
  assert.equal(tryEvaluatePureMathOrLinearEquation('If x^2 + 2x = 8, find x'), null);
  assert.equal(tryEvaluatePureMathOrLinearEquation('What is the capital of France?'), null);
});

test('verifyPracticeAnalysis catches arithmetic mistakes, explanation/label contradictions, unmatched answers, and missing context', () => {
  const arithFix = verifyPracticeAnalysis({
    question: 'What is 15 + 4 * 3?',
    options: ['A. 57', 'B. 27', 'C. 22', 'D. 19'],
    correctOption: 'A',
    answer: '57',
    explanation: '15 + 4 = 19 * 3 = 57.',
    confidence: 0.95,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
    ocrConfidence: 0.94,
  });
  assert.equal(arithFix.correctOption, 'B');
  assert.equal(arithFix.answer, '27');
  assert.ok(arithFix.confidence <= 0.55);
  assert.match(arithFix.ambiguity, /Calculation check/i);

  const expContradiction = verifyPracticeAnalysis({
    question: 'Which blood type is the universal red cell donor?',
    options: ['A. AB+', 'B. A-', 'C. B+', 'D. O-'],
    correctOption: 'B',
    answer: 'A-',
    explanation: 'Type O- lacks A, B, and Rh antigens, so Option D is the universal donor.',
    confidence: 0.94,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
    ocrConfidence: 0.94,
  });
  assert.equal(expContradiction.correctOption, 'D');
  assert.equal(expContradiction.answer, 'O-');
  assert.ok(expContradiction.confidence <= 0.55);

  const unmatched = verifyPracticeAnalysis({
    question: 'Capital of Australia?',
    options: ['A. Sydney', 'B. Melbourne', 'C. Canberra', 'D. Perth'],
    correctOption: 'A',
    answer: 'Brisbane',
    explanation: 'Brisbane is a city in Australia.',
    confidence: 0.92,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
    ocrConfidence: 0.95,
  });
  assert.equal(unmatched.correctOption, 'N/A');
  assert.equal(unmatched.isIncomplete, true);
  assert.ok(unmatched.confidence <= 0.35);

  const missingContext = verifyPracticeAnalysis({
    question: 'According to the graph shown above, what is the velocity at t = 4s?',
    options: ['A. 2 m/s', 'B. 4 m/s'],
    correctOption: 'B',
    answer: '4 m/s',
    explanation: 'From the slope, velocity is 4 m/s.',
    confidence: 0.9,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
    ocrConfidence: 0.92,
  });
  assert.equal(missingContext.isIncomplete, true);
  assert.ok(missingContext.confidence <= 0.35);
  assert.match(missingContext.ambiguity, /insufficient context/i);
});

test('reconcileSourceOptions preserves authoritative source options when AI drops or swaps options', () => {
  const source = ['A. Mars', 'B. Venus', 'C. Saturn', 'D. Mercury'];
  const aiDropped = ['A. Mars', 'B. Saturn', 'C. Mercury'];
  const reconciled = reconcileSourceOptions(source, aiDropped);
  assert.deepEqual(reconciled.options, source);
});

test('areDistinctPracticeQuestions catches negation flips and changed equation constants while ignoring punctuation noise', () => {
  assert.equal(
    areDistinctPracticeQuestions(
      {
        fingerprint: 'fp1',
        question: 'Which of the following is NOT true about enzymes?',
        options: ['A. Lower Ea', 'B. Consumed permanently'],
      },
      {
        fingerprint: 'fp2',
        question: 'Which of the following is true about enzymes?',
        options: ['A. Lower Ea', 'B. Consumed permanently'],
      }
    ),
    true
  );

  assert.equal(
    areDistinctPracticeQuestions(
      {
        fingerprint: 'fp3',
        question: 'Solve for x: 2x + 4 = 10',
        options: ['A. 2', 'B. 3'],
      },
      {
        fingerprint: 'fp4',
        question: 'Solve for x: 2x + 4 = 12',
        options: ['A. 2', 'B. 3'],
      }
    ),
    true
  );

  assert.equal(
    areDistinctPracticeQuestions(
      {
        fingerprint: 'fp_same',
        question: 'What is the capital of France?',
        options: ['A. Rome', 'B. Paris'],
      },
      {
        fingerprint: 'fp_same',
        question: 'What is the capital of France?',
        options: ['A. Rome', 'B. Paris'],
      }
    ),
    false
  );
});

test('parseMcqFromOcr handles numbered options, duplicate labels, dangling prompts, and garbled text honestly', () => {
  const numbered = parseMcqFromOcr(
    'Q4. What is the pH of pure water?\n1. 0\n2. 5\n3. 7\n4. 14',
    0.92
  );
  assert.equal(numbered.isValidPracticeQuestion, true);
  assert.equal(numbered.isIncomplete, false);
  assert.deepEqual(numbered.options, ['1. 0', '2. 5', '3. 7', '4. 14']);

  const duplicateOpt = parseMcqFromOcr(
    'What is Iron?\nA. Ir\nB. Fe\nB. In\nD. Au',
    0.85
  );
  assert.equal(duplicateOpt.isIncomplete, true);
  assert.equal(duplicateOpt.isUncertain, true);

  const dangling = parseMcqFromOcr('Calculate x', 0.85);
  assert.equal(dangling.isIncomplete, true);
  assert.equal(dangling.isUncertain, true);
});

test('companionAlerts handles numbered MCQ options (1-6) and verification warnings accurately', () => {
  const sorted = ['1. 0', '2. 5', '3. 7', '4. 14'];
  assert.equal(resolveAlignedCorrectOption(sorted, 'N/A', '7'), '3');
  assert.equal(isMatchingCorrectOption('3. 7', 2, '3', '7'), true);
  assert.equal(isMatchingCorrectOption('1. 0', 0, '3', '7'), false);
  // Ensure bare numeric values like "4" are not treated as numbered option #4
  assert.equal(isMatchingCorrectOption('4', 1, 'B', '4'), true);

  const warnContent: ReceivedStudyContent = {
    id: 'v1',
    question: 'What is 15 + 4 * 3?',
    options: ['A. 57', 'B. 27'],
    correctOption: 'B',
    answer: '27',
    explanation: 'Important: [Incomplete / Blurry Scan] Verification aligned calculation.\n\n4*3=12, +15=27.',
    confidence: 0.55,
    timestamp: '2026-12-14T10:00:00.000Z',
    status: 'active',
    isIncomplete: false,
  };
  const meta = parseCompanionContentMeta(warnContent);
  assert.equal(meta.kind, 'incomplete-answer');
  assert.match(meta.warningTitle ?? '', /Verification Needed/i);
});

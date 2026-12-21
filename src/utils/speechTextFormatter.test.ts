import test from 'node:test';
import assert from 'node:assert/strict';
import type { PracticeResultRecord } from '../types/study';
import {
  buildSpokenAnswerPlan,
  canSpeakPracticeResult,
  extractQuestionNumber,
  formatSolvingTimeForSpeech,
  formatTextForSpeech,
  splitIntoSpeechChunks,
} from './speechTextFormatter';

function makeResult(overrides: Partial<PracticeResultRecord> = {}): PracticeResultRecord {
  return {
    id: 'res-1',
    fingerprint: 'fp-1',
    question: '5. Which biological process converts sunlight into chemical energy?',
    options: [
      'A. Cellular respiration',
      'B. Photosynthesis',
      'C. Fermentation',
      'D. Osmosis',
    ],
    correctOption: 'B',
    answer: 'Photosynthesis',
    explanation: 'Plants use sunlight to convert carbon dioxide and water into glucose and oxygen.',
    confidence: 0.96,
    processingDurationMs: 120,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

test('extractQuestionNumber recognizes explicit prefixes without confusing math operands', () => {
  assert.equal(extractQuestionNumber('5. What is the capital of France?'), '5');
  assert.equal(extractQuestionNumber('Question number 12: Solve 2x = 10'), '12');
  assert.equal(extractQuestionNumber('Q3) Find the derivative'), '3');
  assert.equal(extractQuestionNumber('(7) Which element has atomic number 6?'), '7');
  assert.equal(extractQuestionNumber('10 kg mass accelerates at 2 m/s^2'), null);
  assert.equal(extractQuestionNumber('5 + 3 = ?'), null);
});

test('buildSpokenAnswerPlan speaks question number, option label, and answer statement ONLY for normal solved answers (no explanation)', () => {
  const plan = buildSpokenAnswerPlan(makeResult());
  assert.equal(plan.eligible, true);
  assert.equal(plan.questionNumber, '5');
  assert.equal(plan.optionLabel, 'B');
  assert.equal(plan.answerStatement, 'Photosynthesis');
  assert.equal(plan.estimatedTimeSeconds, null);
  assert.equal(plan.estimatedTimeText, null);
  assert.equal(plan.explanationText, null);
  assert.equal(
    plan.fullPreviewText,
    'Question number 5. The answer is Option B. Photosynthesis.'
  );
  assert.deepEqual(
    plan.segments.map((s) => s.part),
    ['header', 'option', 'answer']
  );
  assert.ok(plan.segments[0].pauseAfterMs > 0);
  assert.ok(plan.segments[1].pauseAfterMs > 0);
  assert.equal(plan.segments[2].pauseAfterMs, 0);
});

test('buildSpokenAnswerPlan expands abbreviated letter-only answers using the matching option statement without wasting speech on explanation', () => {
  const plan = buildSpokenAnswerPlan(
    makeResult({
      question: 'Question 2: Which gas is most abundant in Earth atmosphere?',
      options: ['A. Oxygen', 'B. Carbon dioxide', 'C. Nitrogen', 'D. Argon'],
      correctOption: 'C',
      answer: 'C',
      explanation: 'Nitrogen makes up about 78 percent of Earth atmosphere.',
    })
  );
  assert.equal(plan.eligible, true);
  assert.equal(plan.answerStatement, 'Nitrogen');
  assert.equal(plan.explanationText, null);
  assert.equal(
    plan.fullPreviewText,
    'Question number 2. The answer is Option C. Nitrogen.'
  );
  assert.doesNotMatch(plan.fullPreviewText, /Estimated time|78 percent/i);
});

test('buildSpokenAnswerPlan matches highlighted MCQ option even when correctOption is omitted or embedded in answer prose', () => {
  const plan = buildSpokenAnswerPlan(
    makeResult({
      question: 'Which gas is most abundant?',
      options: ['A. Oxygen', 'B. Nitrogen', 'C. Helium', 'D. Neon'],
      correctOption: 'N/A',
      answer: 'Nitrogen',
      explanation: '',
    })
  );
  assert.equal(plan.eligible, true);
  assert.equal(plan.optionLabel, 'B');
  assert.equal(plan.answerStatement, 'Nitrogen');
  assert.equal(plan.explanationText, null);
  assert.equal(plan.fullPreviewText, 'The answer is Option B. Nitrogen.');

  const embeddedPlan = buildSpokenAnswerPlan(
    makeResult({
      question: '1. Which gas is most abundant?',
      options: ['A. Oxygen', 'B. Nitrogen', 'C. Helium', 'D. Neon'],
      correctOption: 'N/A',
      answer: 'The answer is B',
      confidence: 0.01,
      explanation: '',
    })
  );
  assert.equal(embeddedPlan.eligible, true);
  assert.equal(embeddedPlan.optionLabel, 'B');
  assert.equal(embeddedPlan.answerStatement, 'Nitrogen');
  assert.equal(
    embeddedPlan.fullPreviewText,
    'Question number 1. The answer is Option B. Nitrogen.'
  );
});

test('buildSpokenAnswerPlan handles numerical and unnumbered answers without extra explanation on normal solved questions', () => {
  const plan = buildSpokenAnswerPlan(
    makeResult({
      question: 'Solve for x: 2x + 5 = 13',
      options: [],
      correctOption: 'N/A',
      answer: 'x = 4',
      explanation: 'Subtract 5 from both sides to get 2x = 8, then divide by 2.',
    })
  );
  assert.equal(plan.eligible, true);
  assert.equal(plan.questionNumber, null);
  assert.equal(plan.optionLabel, null);
  assert.equal(plan.fullPreviewText, 'The answer is: x equals 4.');
  assert.deepEqual(
    plan.segments.map((s) => s.part),
    ['option', 'answer']
  );
  assert.doesNotMatch(plan.fullPreviewText, /Estimated time|Subtract 5/i);
  assert.equal(formatSolvingTimeForSpeech(25), '25 seconds');
  assert.equal(formatSolvingTimeForSpeech(60), '1 minute');
  assert.equal(formatSolvingTimeForSpeech(75), '1 minute 15 seconds');
});

test('formatTextForSpeech converts mathematical operators, exponents, roots, fractions, and units clearly', () => {
  assert.equal(formatTextForSpeech('x^2 + 3x - 5 = 0'), 'x squared plus 3x minus 5 equals 0');
  assert.equal(formatTextForSpeech('√25 = 5'), 'square root of 25 equals 5');
  assert.equal(formatTextForSpeech('9.8 m/s²'), '9.8 meters per second squared');
  assert.equal(formatTextForSpeech('25 m² and 8 cm³'), '25 square meters and 8 cubic centimeters');
  assert.equal(formatTextForSpeech('2 hrs 15 mins'), '2 hours 15 minutes');
  assert.equal(formatTextForSpeech('37 °C ≠ 100 °F'), '37 degrees Celsius is not equal to 100 degrees Fahrenheit');
  assert.equal(formatTextForSpeech('1/2 + 3/4'), '1 over 2 plus 3 over 4');
  assert.equal(formatTextForSpeech('-12 ≤ x ≤ 12'), 'negative 12 is less than or equal to x is less than or equal to 12');
  assert.equal(formatTextForSpeech('e.g., 50 km/h'), 'for example 50 kilometers per hour');
});

test('canSpeakPracticeResult speaks 1%, 2%, 35% real answers strictly as option and statement while suppressing OCR, scanner, blur, and explanation text', () => {
  assert.equal(
    canSpeakPracticeResult(makeResult({ isIncomplete: true, confidence: 0.01 })).eligible,
    true
  );
  assert.equal(
    canSpeakPracticeResult(makeResult({ isIncomplete: true, confidence: 0.02 })).eligible,
    true
  );
  assert.equal(
    canSpeakPracticeResult(makeResult({ isIncomplete: true, confidence: 0.35 })).eligible,
    true
  );
  assert.equal(
    canSpeakPracticeResult(
      makeResult({
        confidence: 0.32,
        verification: {
          complexity: 'simple',
          checksPerformed: [],
          verified: false,
          abstained: true,
          inputClassification: 'missing-information',
        },
      })
    ).eligible,
    true
  );
  assert.equal(
    canSpeakPracticeResult(makeResult({ answer: '', correctOption: 'N/A', explanation: 'Steps to solve.' })).eligible,
    false
  );
  assert.equal(
    canSpeakPracticeResult(
      makeResult({
        answer: '',
        correctOption: 'N/A',
        ambiguity: 'Low OCR confidence (38%) on text-only scan; confirm wording.',
        explanation: '',
      })
    ).eligible,
    false
  );
  assert.equal(
    canSpeakPracticeResult(
      makeResult({
        answer: 'Your question is not visible. Please move to the next question.',
        options: [],
        correctOption: 'N/A',
        explanation: '',
      })
    ).eligible,
    false
  );
  assert.equal(
    canSpeakPracticeResult(
      makeResult({
        answer: 'Image is outside the scanner frame.',
        options: [],
        correctOption: 'N/A',
        explanation: '',
      })
    ).eligible,
    false
  );
  assert.equal(
    canSpeakPracticeResult(
      makeResult({
        correctOption: 'ALERT',
        answer: 'Please adjust the camera.',
        options: [],
      })
    ).eligible,
    false
  );
  assert.equal(
    canSpeakPracticeResult(makeResult({ answer: '', correctOption: 'N/A', explanation: '' })).eligible,
    false
  );

  const answerOnlyPlan = buildSpokenAnswerPlan(
    makeResult({
      isIncomplete: true,
      confidence: 0.01,
      ambiguity: 'Low OCR confidence (38%). Image is outside the scanner frame and too blurry.',
      explanation: 'Important: [Incomplete / Blurry Scan] Blurred edges reconstructed.\n\nLight energy drives glucose synthesis.',
    })
  );
  assert.equal(answerOnlyPlan.eligible, true);
  assert.deepEqual(
    answerOnlyPlan.segments.map((s) => s.part),
    ['header', 'option', 'answer']
  );
  assert.equal(
    answerOnlyPlan.fullPreviewText,
    'Question number 5. The answer is Option B. Photosynthesis.'
  );
  assert.equal(answerOnlyPlan.explanationText, null);
  assert.doesNotMatch(
    answerOnlyPlan.fullPreviewText,
    /OCR|confidence|outside|scanner|blur|Incomplete|Light energy/i
  );

  const multiItemPlan = buildSpokenAnswerPlan(
    makeResult({
      isIncomplete: true,
      confidence: 0.12,
      ambiguity: 'Low OCR confidence (41%) on text-only scan.',
      items: [
        {
          question: '1. Capital of France?',
          options: ['A. Rome', 'B. Paris'],
          correctOption: 'B',
          answer: 'Paris',
          explanation: 'Paris is the capital.',
        },
        {
          question: '2. Largest planet?',
          options: ['A. Jupiter', 'B. Mars'],
          correctOption: 'A',
          answer: 'Jupiter',
          explanation: 'Jupiter is the largest.',
        },
      ],
    })
  );
  assert.equal(multiItemPlan.eligible, true);
  assert.equal(multiItemPlan.explanationText, null);
  assert.equal(
    multiItemPlan.fullPreviewText,
    'Question number 1. The answer is Option B. Paris. Question number 2. The answer is Option A. Jupiter.'
  );
  assert.doesNotMatch(multiItemPlan.fullPreviewText, /OCR|confidence|capital|largest/i);
});

test('splitIntoSpeechChunks splits long explanations cleanly without cutting sentences mid-way', () => {
  const longText =
    'First sentence explains the core rule clearly. Second sentence gives the numerical verification step. Third sentence confirms the units match the question requirement. Fourth sentence summarizes why other options are incorrect.';
  const chunks = splitIntoSpeechChunks(longText, 110);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 110));
  assert.equal(chunks.join(' '), longText);
});

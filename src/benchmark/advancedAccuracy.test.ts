import test from 'node:test';
import assert from 'node:assert/strict';
import { runAllAdvancedBenchmarks } from './advancedMetrics';
import {
  DEV_ADAPTIVE_SOLVER_CASES,
  makeMockCompletion,
} from './advancedBenchmarkDataset';
import { parseNaraRouterAnalyzeResponse } from '../../server/naraRouterService';
import {
  auditExplanationStepEqualities,
  tryVerifyAdvancedMathOrLogic,
  verifyPracticeAnalysis,
} from '../../server/practiceVerifier';
import {
  areDistinctPracticeQuestions,
  normalizePracticeText,
  parseMcqFromOcr,
} from '../utils/mcqParser';

test('advanced accuracy dev benchmark passes all 9 metrics cleanly and holdout meets high generalization with zero false confidence', () => {
  const { dev, holdout } = runAllAdvancedBenchmarks();

  assert.deepEqual(dev.failures, []);
  assert.equal(dev.symbolRecognitionAccuracy.pct, 100);
  assert.equal(dev.mathExpressionReconstructionAccuracy.pct, 100);
  assert.equal(dev.questionInterpretationAccuracy.pct, 100);
  assert.equal(dev.calculationAccuracy.pct, 100);
  assert.equal(dev.finalAnswerCorrectness.pct, 100);
  assert.equal(dev.reasoningConsistency.pct, 100);
  assert.equal(dev.verificationEffectiveness.pct, 100);
  assert.equal(dev.uncertaintyDetectionAccuracy.pct, 100);
  assert.equal(dev.falseConfidenceRate.pct, 0);

  assert.equal(holdout.symbolRecognitionAccuracy.pct, 100);
  assert.equal(holdout.mathExpressionReconstructionAccuracy.pct, 100);
  assert.equal(holdout.questionInterpretationAccuracy.pct, 100);
  assert.equal(holdout.calculationAccuracy.pct, 100);
  assert.equal(holdout.finalAnswerCorrectness.pct, 100);
  assert.equal(holdout.reasoningConsistency.pct, 100);
  assert.equal(holdout.verificationEffectiveness.pct, 100);
  assert.ok(holdout.uncertaintyDetectionAccuracy.pct >= 95);
  assert.equal(holdout.falseConfidenceRate.pct, 0);
});

test('adaptive verification scales check count by question complexity across dev cases', () => {
  for (const sc of DEV_ADAPTIVE_SOLVER_CASES) {
    const res = parseNaraRouterAnalyzeResponse(sc.simulatedCompletion, sc.payload, sc.hasImage);
    assert.ok(res.verification, `Missing verification summary for ${sc.id}`);
    assert.ok(
      res.verification.checksPerformed.length >= sc.expectedMinVerificationChecks,
      `${sc.id} ran ${res.verification.checksPerformed.length} checks, expected >= ${sc.expectedMinVerificationChecks}`
    );
  }
});

test('math reconstruction preserves vulgar mixed numbers, grouped exponents/subscripts, and matrices', () => {
  const mixed = parseMcqFromOcr('Simplify 2 ¾ + 1 ½ − ⅝.\nA. 3 ⅝\nB. 4 ¼', 0.92);
  assert.equal(mixed.isUncertain, false);
  assert.match(mixed.normalizedText, /2 3\/4/);
  assert.match(mixed.normalizedText, /1 1\/2/);

  const expSub = parseMcqFromOcr('Find a₁ + aₙ₋₁ + 10²³\nA. 1\nB. 2', 0.91);
  assert.match(expSub.normalizedText, /a_1/);
  assert.match(expSub.normalizedText, /a_n-1/);
  assert.match(expSub.normalizedText, /10\^23/);

  const matrix = parseMcqFromOcr('Find det(A):\n[ 3   2 ]\n[ 1   4 ]\nA. 10\nB. 14', 0.91);
  assert.equal(matrix.isValidPracticeQuestion, true);
  assert.equal(matrix.isUncertain, false);
  assert.match(matrix.normalizedText, /\[3, 2\]/);
  assert.match(matrix.normalizedText, /\[1, 4\]/);
  assert.ok(normalizePracticeText('6 ÷ 2(1 + 2)').includes('/'));
});

test('contrast pairs discriminate sign, operator, trig function, and quantifier changes', () => {
  assert.equal(
    areDistinctPracticeQuestions(
      { question: 'Evaluate 2^(-3) + 1', options: ['A. 9/8', 'B. 9'] },
      { question: 'Evaluate 2^(3) + 1', options: ['A. 9/8', 'B. 9'] }
    ),
    true
  );
  assert.equal(
    areDistinctPracticeQuestions(
      { question: 'What is sin(0) + 2?', options: ['A. 2', 'B. 3'] },
      { question: 'What is cos(0) + 2?', options: ['A. 2', 'B. 3'] }
    ),
    true
  );
  assert.equal(
    areDistinctPracticeQuestions(
      { question: 'Solve x + 3 > 7', options: ['A. x > 4', 'B. x < 4'] },
      { question: 'Solve x - 3 < 7', options: ['A. x > 4', 'B. x < 4'] }
    ),
    true
  );
  assert.equal(
    areDistinctPracticeQuestions(
      { question: 'Probability of rolling at least one 6', options: ['A. 11/36', 'B. 25/36'] },
      { question: 'Probability of rolling at most one 6', options: ['A. 11/36', 'B. 25/36'] }
    ),
    true
  );
});

test('advanced deterministic solvers verify integrals, derivatives, 3x3 determinants, systems, quadratics, and domain restrictions', () => {
  const integral = tryVerifyAdvancedMathOrLogic('Evaluate ∫_0^2 (3x^2 + 2) dx', 'complex');
  assert.equal(integral?.numericValue, 12);
  assert.ok((integral?.checksPerformed.length ?? 0) >= 2);

  const deriv = tryVerifyAdvancedMathOrLogic('Find d/dx(x^3 - 4x) at x = 2', 'complex');
  assert.equal(deriv?.numericValue, 8);

  const det3 = tryVerifyAdvancedMathOrLogic('Find det([[1, 2, 0], [0, 3, 1], [2, 0, 1]])', 'complex');
  // 1*(3 - 0) - 2*(0 - 2) + 0 = 7
  assert.equal(det3?.numericValue, 7);

  const sys = tryVerifyAdvancedMathOrLogic('Solve: 2x + y = 7; x - y = 2', 'complex');
  assert.equal(sys?.solutionPair?.val1, 3);
  assert.equal(sys?.solutionPair?.val2, 1);

  const quad = tryVerifyAdvancedMathOrLogic('Solve for x: x^2 - 5x + 6 = 0', 'complex');
  assert.deepEqual(quad?.roots, [2, 3]);

  const rationalExtraneous = tryVerifyAdvancedMathOrLogic(
    'Solve for x: (x^2 - 4)/(x - 2) = 4',
    'complex'
  );
  assert.equal(rationalExtraneous?.kind, 'no-solution');

  const radicalExtraneous = tryVerifyAdvancedMathOrLogic(
    'Find all real solutions to √(x + 3) = -2',
    'complex'
  );
  assert.equal(radicalExtraneous?.kind, 'no-solution');
});

test('explanation step auditor catches arithmetic errors while allowing valid decimal & mixed-number chains', () => {
  const bad = auditExplanationStepEqualities('Speed = 360 / 4.5 = 70 km/h.');
  assert.equal(bad.hasDiscrepancy, true);
  assert.equal(bad.correctedStepValue, 80);

  const validDecimal = auditExplanationStepEqualities('Kinetic energy is 0.5 * 4 * 25 = 50 J.');
  assert.equal(validDecimal.hasDiscrepancy, false);

  const validMixed = auditExplanationStepEqualities('2 3/4 = 11/4 and 1 1/2 = 6/4.');
  assert.equal(validMixed.hasDiscrepancy, false);
});

test('verifier abstains honestly when MCQ options contain no valid calculated match or context is missing', () => {
  const noMatchingOption = verifyPracticeAnalysis({
    question: 'What is 15 + 4 * 3?',
    options: ['A. 20', 'B. 24', 'C. 30', 'D. 32'],
    correctOption: 'C',
    answer: '30',
    explanation: '15 + 15 = 30.',
    confidence: 0.91,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
    ocrConfidence: 0.94,
  });
  assert.equal(noMatchingOption.correctOption, 'N/A');
  assert.equal(noMatchingOption.isIncomplete, true);
  assert.equal(noMatchingOption.verification.abstained, true);
  assert.ok(noMatchingOption.confidence <= 0.35);

  const ambigRes = parseNaraRouterAnalyzeResponse(
    makeMockCompletion({
      hasQuestion: true,
      question: 'Evaluate 6 ÷ 2(1 + 2)',
      options: ['A. 1', 'B. 9'],
      explanation: 'Left to right gives 9.',
      correctOption: 'B',
      answer: '9',
      confidence: 0.97,
      ambiguity: '',
      isIncomplete: false,
    }),
    { question: 'Evaluate 6 ÷ 2(1 + 2)', options: ['A. 1', 'B. 9'], ocrConfidence: 0.93 },
    false
  );
  assert.ok(ambigRes.confidence <= 0.55);
  assert.match(ambigRes.ambiguity, /ambiguous/i);
});

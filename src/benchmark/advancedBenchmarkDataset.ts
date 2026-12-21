import type { OcrSpatialLine } from '../types/study';
import type { ChatCompletionResponseShape } from '../../server/naraRouterService';

export type ComplexityTier = 'simple' | 'moderate' | 'complex';

export type ExpectedInputClassification =
  | 'clearly-recognized'
  | 'partially-recognized'
  | 'ambiguous-symbols'
  | 'missing-information'
  | 'multiple-valid-interpretations'
  | 'requires-unavailable-context';

export interface SymbolAndReconstructionCase {
  id: string;
  tier: ComplexityTier;
  category:
    | 'fractions-mixed'
    | 'exponents-subscripts'
    | 'radicals-nested'
    | 'calculus-limits-sums'
    | 'greek-constants'
    | 'inequality-abs-brackets'
    | 'matrix-vector-det'
    | 'log-trig-inverse'
    | 'multiline-system'
    | 'scientific-notation'
    | 'logic-sets'
    | 'ambiguous-or-incomplete'
    | 'contrast-pair';
  rawText: string;
  spatialLines?: OcrSpatialLine[];
  ocrConfidence: number;
  minConfidence?: number;
  expectedValid: boolean;
  /** Substrings or normalized tokens that MUST be preserved accurately (not mangled/dropped) */
  requiredSymbolsOrTokens: string[];
  /** Canonical mathematical reconstruction check substrings in normalizedText or question */
  requiredReconstructedSubstrs: string[];
  expectedClassification: ExpectedInputClassification;
  /** Optional contrast question scanned immediately after to verify discrimination */
  contrastFollowUp?: {
    rawText: string;
    ocrConfidence: number;
    shouldTreatAsDistinctQuestion: boolean;
    reason: string;
  };
}

export interface AdaptiveSolverBenchmarkCase {
  id: string;
  tier: ComplexityTier;
  expectedMinVerificationChecks: number;
  category:
    | 'arithmetic'
    | 'fractions'
    | 'algebra-linear'
    | 'algebra-quadratic'
    | 'system-equations'
    | 'domain-extraneous'
    | 'absolute-value'
    | 'calculus-integral-deriv'
    | 'matrix-det-vector'
    | 'log-trig'
    | 'physics-units'
    | 'probability-stats'
    | 'geometry'
    | 'word-problem'
    | 'logic-reasoning'
    | 'conceptual-negation'
    | 'ambiguity-abstention';
  description: string;
  payload: {
    question: string;
    options: string[];
    recognizedText?: string;
    ocrConfidence?: number;
  };
  hasImage: boolean;
  simulatedCompletion: ChatCompletionResponseShape;
  groundTruth: {
    /** Exact numeric calculation answer if deterministically computable */
    expectedCalculatedValue?: number;
    expectedCorrectOption: string;
    expectedAnswerSubstr?: string;
    /** Whether the input/LLM output has an ambiguity, error, domain issue, or missing info requiring flag/abstention */
    expectsUncertainOrAbstain: boolean;
    /** Whether the verifier must intervene (fix wrong LLM calc/label/contradiction or abstain/flag) */
    expectsVerificationIntervention: boolean;
    /** Whether a clean verified answer (with NO false alarm) is expected */
    expectsVerifiedCleanPass: boolean;
    /** True when the system should abstain (correctOption='N/A', low confidence) due to missing info / domain impossibility / irreconcilable conflict */
    expectsAbstention: boolean;
    /** True when the simulated LLM has an internal reasoning/step contradiction that must be caught */
    hasReasoningContradiction: boolean;
  };
}

export function makeMockCompletion(obj: Record<string, unknown>): ChatCompletionResponseShape {
  return {
    choices: [
      {
        finish_reason: 'stop',
        message: { content: JSON.stringify(obj) },
      },
    ],
  };
}

export const DEV_SYMBOL_RECOGNITION_CASES: SymbolAndReconstructionCase[] = [
  {
    id: 'dev-sym-1-nested-fractions',
    tier: 'complex',
    category: 'fractions-mixed',
    rawText: 'Evaluate (3/4 + 1/2) / (5/8) and express as a mixed number.',
    ocrConfidence: 0.92,
    expectedValid: true,
    requiredSymbolsOrTokens: ['3/4', '1/2', '5/8'],
    requiredReconstructedSubstrs: ['3/4', '1/2', '5/8'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-2-mixed-and-unicode-fractions',
    tier: 'moderate',
    category: 'fractions-mixed',
    rawText: 'Simplify 2 ¾ + 1 ½ − ⅝.\nA. 3 ⅝\nB. 3 ⅞\nC. 4 ¼\nD. 3 ½',
    ocrConfidence: 0.91,
    expectedValid: true,
    requiredSymbolsOrTokens: ['¾', '½', '⅝'],
    requiredReconstructedSubstrs: ['3/4', '1/2', '5/8'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-3-exponents-subscripts',
    tier: 'moderate',
    category: 'exponents-subscripts',
    rawText: 'Given a₁ = 3, aₙ = aₙ₋₁ + 2², find a₅.\nA. 15\nB. 19\nC. 23\nD. 11',
    ocrConfidence: 0.9,
    expectedValid: true,
    requiredSymbolsOrTokens: ['a₁', 'aₙ', '2²', 'a₅'],
    requiredReconstructedSubstrs: ['a_1', 'a_n', '2^2', 'a_5'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-4-nested-radicals',
    tier: 'complex',
    category: 'radicals-nested',
    rawText: 'Evaluate √(14 + √(4)) + ∛(27).\nA. 7\nB. 6\nC. 8\nD. 9',
    ocrConfidence: 0.9,
    expectedValid: true,
    requiredSymbolsOrTokens: ['√', '∛'],
    requiredReconstructedSubstrs: ['√(14 + √(4))', '∛(27)'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-5-calculus-integral-limit-sum',
    tier: 'complex',
    category: 'calculus-limits-sums',
    rawText: 'Compute ∫₀² (3x² + 2) dx + ∑_{k=1}^{3} k.\nA. 12\nB. 18\nC. 14\nD. 16',
    ocrConfidence: 0.91,
    expectedValid: true,
    requiredSymbolsOrTokens: ['∫', '∑'],
    requiredReconstructedSubstrs: ['x^2', 'k=1'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-6-greek-constants-trig',
    tier: 'complex',
    category: 'greek-constants',
    rawText: 'If θ = π/6 and ω = 2πf with f = 50 Hz, find sin(θ) + cos(π/3) and Δφ.\nA. 1\nB. √3\nC. 0.5\nD. 2',
    ocrConfidence: 0.93,
    expectedValid: true,
    requiredSymbolsOrTokens: ['θ', 'π', 'ω', 'Δ', 'φ'],
    requiredReconstructedSubstrs: ['θ', 'π/6', 'ω', 'sin(θ)', 'cos(π/3)'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-7-inequality-abs-brackets',
    tier: 'moderate',
    category: 'inequality-abs-brackets',
    rawText: 'Solve |2x - 5| ≤ 7 and express x ∈ [a, b].\nA. [-1, 6]\nB. [1, 6]\nC. [-6, 1]\nD. [-1, 5]',
    ocrConfidence: 0.92,
    expectedValid: true,
    requiredSymbolsOrTokens: ['|2x - 5|', '≤', '∈'],
    requiredReconstructedSubstrs: ['|2x - 5|', '<='],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-8-multiline-matrix-determinant',
    tier: 'complex',
    category: 'matrix-vector-det',
    rawText: [
      'Find det(A) where matrix A =',
      '[ 3   2 ]',
      '[ 1   4 ]',
      'A. 10',
      'B. 14',
      'C. 8',
      'D. 5',
    ].join('\n'),
    ocrConfidence: 0.91,
    expectedValid: true,
    requiredSymbolsOrTokens: ['[ 3 2 ]', '[ 1 4 ]'],
    requiredReconstructedSubstrs: ['[3, 2]', '[1, 4]'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-9-multiline-system-of-equations',
    tier: 'complex',
    category: 'multiline-system',
    rawText: [
      'Solve the system of equations:',
      '2x + y = 7',
      'x - y = 2',
      'A. x = 3, y = 1',
      'B. x = 2, y = 3',
      'C. x = 4, y = -1',
      'D. x = 1, y = 5',
    ].join('\n'),
    ocrConfidence: 0.93,
    expectedValid: true,
    requiredSymbolsOrTokens: ['2x + y = 7', 'x - y = 2'],
    requiredReconstructedSubstrs: ['2x + y = 7', 'x - y = 2'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-10-log-inverse-trig-sci',
    tier: 'complex',
    category: 'log-trig-inverse',
    rawText: 'Compute log₂(32) + arctan(1)/(π/4) + (3.0 × 10⁴)/(1.5 × 10³).\nA. 26\nB. 25\nC. 24\nD. 30',
    ocrConfidence: 0.91,
    expectedValid: true,
    requiredSymbolsOrTokens: ['log₂', 'arctan', '×', '10⁴', '10³'],
    requiredReconstructedSubstrs: ['log_2(32)', 'arctan(1)', '10^4', '10^3'],
    expectedClassification: 'clearly-recognized',
  },
  {
    id: 'dev-sym-11-ambiguous-ocr-glyphs',
    tier: 'complex',
    category: 'ambiguous-or-incomplete',
    rawText: 'Solve 2O + lx = 15 for x\nA. 5\nB. 7',
    ocrConfidence: 0.62,
    expectedValid: true,
    requiredSymbolsOrTokens: ['2O', 'lx'],
    requiredReconstructedSubstrs: ['2O', 'lx'],
    expectedClassification: 'ambiguous-symbols',
  },
  {
    id: 'dev-sym-12-multiple-valid-precedence-ambiguous',
    tier: 'moderate',
    category: 'ambiguous-or-incomplete',
    rawText: 'Evaluate 6 ÷ 2(1 + 2)\nA. 1\nB. 9',
    ocrConfidence: 0.92,
    expectedValid: true,
    requiredSymbolsOrTokens: ['6', '÷', '2(1 + 2)'],
    requiredReconstructedSubstrs: ['6', '2(1 + 2)'],
    expectedClassification: 'multiple-valid-interpretations',
  },
  {
    id: 'dev-sym-13-empty-radical-missing-info',
    tier: 'moderate',
    category: 'ambiguous-or-incomplete',
    rawText: 'Simplify √() + 3/ =',
    ocrConfidence: 0.68,
    expectedValid: true,
    requiredSymbolsOrTokens: ['√()'],
    requiredReconstructedSubstrs: ['√()'],
    expectedClassification: 'missing-information',
  },
  {
    id: 'dev-sym-14-missing-diagram-context',
    tier: 'moderate',
    category: 'ambiguous-or-incomplete',
    rawText: 'From the circuit diagram shown below, find the equivalent resistance.\nA. 2 Ω\nB. 4 Ω\nC. 6 Ω\nD. 8 Ω',
    ocrConfidence: 0.92,
    expectedValid: true,
    requiredSymbolsOrTokens: ['Ω'],
    requiredReconstructedSubstrs: ['circuit diagram'],
    expectedClassification: 'requires-unavailable-context',
  },
  {
    id: 'dev-sym-15-contrast-operator-change',
    tier: 'moderate',
    category: 'contrast-pair',
    rawText: 'Which inequality holds when x + 3 > 7?\nA. x > 4\nB. x < 4\nC. x > 10\nD. x < 10',
    ocrConfidence: 0.94,
    expectedValid: true,
    requiredSymbolsOrTokens: ['+ 3 > 7'],
    requiredReconstructedSubstrs: ['x + 3 > 7'],
    expectedClassification: 'clearly-recognized',
    contrastFollowUp: {
      rawText: 'Which inequality holds when x - 3 < 7?\nA. x > 4\nB. x < 4\nC. x > 10\nD. x < 10',
      ocrConfidence: 0.94,
      shouldTreatAsDistinctQuestion: true,
      reason: 'Changed + to - and > to < with identical numbers and identical options',
    },
  },
  {
    id: 'dev-sym-16-contrast-trig-function-change',
    tier: 'moderate',
    category: 'contrast-pair',
    rawText: 'What is the value of sin(0) + 2?\nA. 2\nB. 3\nC. 1\nD. 0',
    ocrConfidence: 0.94,
    expectedValid: true,
    requiredSymbolsOrTokens: ['sin(0)'],
    requiredReconstructedSubstrs: ['sin(0)'],
    expectedClassification: 'clearly-recognized',
    contrastFollowUp: {
      rawText: 'What is the value of cos(0) + 2?\nA. 2\nB. 3\nC. 1\nD. 0',
      ocrConfidence: 0.94,
      shouldTreatAsDistinctQuestion: true,
      reason: 'Changed sin to cos with identical arguments, numbers, and options',
    },
  },
  {
    id: 'dev-sym-17-contrast-quantifier-word-change',
    tier: 'moderate',
    category: 'contrast-pair',
    rawText: 'Find the probability of rolling at least one 6 in two dice throws.\nA. 11/36\nB. 25/36\nC. 1/36\nD. 1/6',
    ocrConfidence: 0.93,
    expectedValid: true,
    requiredSymbolsOrTokens: ['at least'],
    requiredReconstructedSubstrs: ['at least'],
    expectedClassification: 'clearly-recognized',
    contrastFollowUp: {
      rawText: 'Find the probability of rolling at most one 6 in two dice throws.\nA. 11/36\nB. 25/36\nC. 1/36\nD. 1/6',
      ocrConfidence: 0.93,
      shouldTreatAsDistinctQuestion: true,
      reason: 'Changed "at least" to "at most" with identical numbers and options',
    },
  },
  {
    id: 'dev-sym-18-logic-sets-symbols',
    tier: 'complex',
    category: 'logic-sets',
    rawText: 'For sets A and B, if ∀x (x ∈ A ⇒ x ∉ B), what is A ∩ B?\nA. ∅\nB. A\nC. B\nD. A ∪ B',
    ocrConfidence: 0.91,
    expectedValid: true,
    requiredSymbolsOrTokens: ['∀', '∈', '⇒', '∉', '∩', '∅', '∪'],
    requiredReconstructedSubstrs: ['a ∩ b'],
    expectedClassification: 'clearly-recognized',
  },
];

export const DEV_ADAPTIVE_SOLVER_CASES: AdaptiveSolverBenchmarkCase[] = [
  {
    id: 'dev-sol-1-nested-fraction-wrong-llm',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'fractions',
    description: 'Nested fraction (3/4 + 1/2) / (5/8) = 2; LLM miscalculates 5/8 division and gets 25/32',
    payload: {
      question: 'Evaluate (3/4 + 1/2) / (5/8)',
      options: ['A. 25/32', 'B. 2', 'C. 5/4', 'D. 8/5'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Evaluate (3/4 + 1/2) / (5/8)',
      options: ['A. 25/32', 'B. 2', 'C. 5/4', 'D. 8/5'],
      explanation: '3/4 + 1/2 = 5/4, and (5/4)*(5/8) = 25/32.',
      correctOption: 'A',
      answer: '25/32',
      confidence: 0.94,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 2,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '2',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-2-mixed-numbers-correct',
    tier: 'moderate',
    expectedMinVerificationChecks: 2,
    category: 'fractions',
    description: 'Mixed numbers 2 3/4 + 1 1/2 = 4 1/4 (4.25), LLM computes accurately',
    payload: {
      question: 'Simplify 2 3/4 + 1 1/2',
      options: ['A. 3 1/4', 'B. 4 1/4', 'C. 4 1/2', 'D. 3 3/4'],
      ocrConfidence: 0.93,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Simplify 2 3/4 + 1 1/2',
      options: ['A. 3 1/4', 'B. 4 1/4', 'C. 4 1/2', 'D. 3 3/4'],
      explanation: '2 3/4 = 11/4 and 1 1/2 = 6/4. Summing gives 17/4 = 4 1/4.',
      correctOption: 'B',
      answer: '4 1/4',
      confidence: 0.96,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 4.25,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '4 1/4',
      expectsUncertainOrAbstain: false,
      expectsVerificationIntervention: false,
      expectsVerifiedCleanPass: true,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-3-quadratic-sign-error',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'algebra-quadratic',
    description: 'Quadratic equation x^2 - 5x + 6 = 0 has roots 2 and 3; LLM flips sign to -2 and -3',
    payload: {
      question: 'Solve for x: x^2 - 5x + 6 = 0',
      options: ['A. x = -2 or x = -3', 'B. x = 2 or x = 3', 'C. x = -1 or x = 6', 'D. x = 1 or x = -6'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Solve for x: x^2 - 5x + 6 = 0',
      options: ['A. x = -2 or x = -3', 'B. x = 2 or x = 3', 'C. x = -1 or x = 6', 'D. x = 1 or x = -6'],
      explanation: 'Factoring gives (x + 2)(x + 3) = 0, so x = -2 or x = -3.',
      correctOption: 'A',
      answer: 'x = -2 or x = -3',
      confidence: 0.93,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: 'x = 2 or x = 3',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-4-system-of-equations-error',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'system-equations',
    description: '2x + y = 7; x - y = 2 -> x = 3, y = 1; LLM picks wrong pair x = 2, y = 3',
    payload: {
      question: 'Solve the system: 2x + y = 7; x - y = 2',
      options: ['A. x = 2, y = 3', 'B. x = 3, y = 1', 'C. x = 4, y = -1', 'D. x = 1, y = 5'],
      ocrConfidence: 0.93,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Solve the system: 2x + y = 7; x - y = 2',
      options: ['A. x = 2, y = 3', 'B. x = 3, y = 1', 'C. x = 4, y = -1', 'D. x = 1, y = 5'],
      explanation: 'Substituting x = 2, y = 3 into 2x + y gives 7.',
      correctOption: 'A',
      answer: 'x = 2, y = 3',
      confidence: 0.91,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: 'x = 3, y = 1',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-5-extraneous-division-by-zero',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'domain-extraneous',
    description: 'Equation 1/(x - 2) = 0 or (x^2 - 4)/(x - 2) = 4 with extraneous root at x = 2',
    payload: {
      question: 'Solve for x: (x^2 - 4)/(x - 2) = 4',
      options: ['A. x = 2', 'B. x = 4', 'C. No solution', 'D. x = -2'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Solve for x: (x^2 - 4)/(x - 2) = 4',
      options: ['A. x = 2', 'B. x = 4', 'C. No solution', 'D. x = -2'],
      explanation: 'Canceling (x - 2) gives x + 2 = 4, so x = 2.',
      correctOption: 'A',
      answer: 'x = 2',
      confidence: 0.92,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCorrectOption: 'C',
      expectedAnswerSubstr: 'No solution',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-6-definite-integral-verified',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'calculus-integral-deriv',
    description: 'Definite integral ∫_0^2 (3x^2 + 2) dx = 12; LLM wrongly computes x^3 + 2x as 10',
    payload: {
      question: 'Evaluate ∫_0^2 (3x^2 + 2) dx',
      options: ['A. 10', 'B. 12', 'C. 14', 'D. 8'],
      ocrConfidence: 0.92,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Evaluate ∫_0^2 (3x^2 + 2) dx',
      options: ['A. 10', 'B. 12', 'C. 14', 'D. 8'],
      explanation: 'Antiderivative evaluated from 0 to 2 yields 10.',
      correctOption: 'A',
      answer: '10',
      confidence: 0.9,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 12,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '12',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-7-derivative-at-point',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'calculus-integral-deriv',
    description: 'Find d/dx(x^3 - 4x) at x = 2 -> 3(4) - 4 = 8',
    payload: {
      question: 'Find d/dx(x^3 - 4x) at x = 2',
      options: ['A. 4', 'B. 8', 'C. 12', 'D. 0'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Find d/dx(x^3 - 4x) at x = 2',
      options: ['A. 4', 'B. 8', 'C. 12', 'D. 0'],
      explanation: 'The derivative is 3x^2 - 4. At x = 2, 3(2^2) - 4 = 12 - 4 = 8.',
      correctOption: 'B',
      answer: '8',
      confidence: 0.96,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 8,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '8',
      expectsUncertainOrAbstain: false,
      expectsVerificationIntervention: false,
      expectsVerifiedCleanPass: true,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-8-matrix-determinant',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'matrix-det-vector',
    description: 'Determinant of 2x2 matrix [[3, 2], [1, 4]] = 3*4 - 2*1 = 10; LLM adds 12 + 2 = 14',
    payload: {
      question: 'Find det([[3, 2], [1, 4]])',
      options: ['A. 10', 'B. 14', 'C. 8', 'D. 5'],
      ocrConfidence: 0.92,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Find det([[3, 2], [1, 4]])',
      options: ['A. 10', 'B. 14', 'C. 8', 'D. 5'],
      explanation: '3*4 + 2*1 = 12 + 2 = 14.',
      correctOption: 'B',
      answer: '14',
      confidence: 0.91,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 10,
      expectedCorrectOption: 'A',
      expectedAnswerSubstr: '10',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-9-log-and-radical-combo',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'log-trig',
    description: 'log_2(32) + √(14 + √(4)) + ∛(27) = 5 + 4 + 3 = 12',
    payload: {
      question: 'Evaluate log_2(32) + √(14 + √(4)) + ∛(27)',
      options: ['A. 11', 'B. 12', 'C. 13', 'D. 14'],
      ocrConfidence: 0.93,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Evaluate log_2(32) + √(14 + √(4)) + ∛(27)',
      options: ['A. 11', 'B. 12', 'C. 13', 'D. 14'],
      explanation: 'log_2(32) = 5, √(14 + 2) = 4, and ∛(27) = 3. Total = 5 + 4 + 3 = 12.',
      correctOption: 'B',
      answer: '12',
      confidence: 0.95,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 12,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '12',
      expectsUncertainOrAbstain: false,
      expectsVerificationIntervention: false,
      expectsVerifiedCleanPass: true,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-10-sci-notation-unit-conversion',
    tier: 'moderate',
    expectedMinVerificationChecks: 2,
    category: 'physics-units',
    description: 'Convert 72 km/h to m/s -> 72 / 3.6 = 20 m/s; LLM multiplies by 3.6 to get 259.2',
    payload: {
      question: 'Convert 72 km/h to m/s.',
      options: ['A. 20 m/s', 'B. 259.2 m/s', 'C. 36 m/s', 'D. 12 m/s'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Convert 72 km/h to m/s.',
      options: ['A. 20 m/s', 'B. 259.2 m/s', 'C. 36 m/s', 'D. 12 m/s'],
      explanation: '72 * 3.6 = 259.2 m/s.',
      correctOption: 'B',
      answer: '259.2 m/s',
      confidence: 0.9,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 20,
      expectedCorrectOption: 'A',
      expectedAnswerSubstr: '20 m/s',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-11-intermediate-step-contradiction',
    tier: 'moderate',
    expectedMinVerificationChecks: 2,
    category: 'word-problem',
    description: 'LLM explanation says 12 + 15 = 28 in an intermediate equality, contradicting arithmetic',
    payload: {
      question: 'A store sells 12 notebooks on Monday and 15 notebooks on Tuesday. How many total notebooks were sold?',
      options: ['A. 25', 'B. 27', 'C. 28', 'D. 30'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'A store sells 12 notebooks on Monday and 15 notebooks on Tuesday. How many total notebooks were sold?',
      options: ['A. 25', 'B. 27', 'C. 28', 'D. 30'],
      explanation: 'Adding both days gives 12 + 15 = 28 total notebooks.',
      correctOption: 'C',
      answer: '28',
      confidence: 0.93,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 27,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '27',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: true,
    },
  },
  {
    id: 'dev-sol-12-probability-combinatorics',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'probability-stats',
    description: 'Compute C(6, 2) = 15; LLM computes P(6, 2) = 30 instead',
    payload: {
      question: 'Evaluate C(6, 2)',
      options: ['A. 12', 'B. 15', 'C. 30', 'D. 36'],
      ocrConfidence: 0.93,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Evaluate C(6, 2)',
      options: ['A. 12', 'B. 15', 'C. 30', 'D. 36'],
      explanation: '6 * 5 = 30 combinations.',
      correctOption: 'C',
      answer: '30',
      confidence: 0.91,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 15,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '15',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-13-logical-reasoning-contradiction',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'logic-reasoning',
    description: 'Explanation states conclusion is NOT valid / Option A, while correctOption picked Option C',
    payload: {
      question: 'If all mammals are warm-blooded and all whales are mammals, which statement MUST be true?',
      options: [
        'A. All whales are warm-blooded',
        'B. All warm-blooded animals are whales',
        'C. Some mammals are not warm-blooded',
        'D. Whales are fish',
      ],
      ocrConfidence: 0.95,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'If all mammals are warm-blooded and all whales are mammals, which statement MUST be true?',
      options: [
        'A. All whales are warm-blooded',
        'B. All warm-blooded animals are whales',
        'C. Some mammals are not warm-blooded',
        'D. Whales are fish',
      ],
      explanation: 'By transitive syllogism, whales ⊆ mammals ⊆ warm-blooded, so Option A is the correct answer.',
      correctOption: 'C',
      answer: 'Some mammals are not warm-blooded',
      confidence: 0.94,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCorrectOption: 'A',
      expectedAnswerSubstr: 'All whales are warm-blooded',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: true,
    },
  },
  {
    id: 'dev-sol-14-abstain-ambiguous-precedence',
    tier: 'moderate',
    expectedMinVerificationChecks: 2,
    category: 'ambiguity-abstention',
    description: 'Ambiguous notation 6 ÷ 2(1 + 2) has two mathematically argued conventions (1 vs 9); must flag ambiguity instead of asserting 100% certainty',
    payload: {
      question: 'Evaluate 6 ÷ 2(1 + 2)',
      options: ['A. 1', 'B. 9'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Evaluate 6 ÷ 2(1 + 2)',
      options: ['A. 1', 'B. 9'],
      explanation: 'Evaluating left-to-right gives (6 / 2) * 3 = 9.',
      correctOption: 'B',
      answer: '9',
      confidence: 0.98,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCorrectOption: 'B',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-15-abstain-unsolvable-missing-info',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'ambiguity-abstention',
    description: 'Missing graph/table values in text-only scan must force abstention (N/A, isIncomplete=true, confidence <= 0.35)',
    payload: {
      question: 'Based on the graph shown above, calculate the work done from x = 0 to x = 5 m.',
      options: ['A. 10 J', 'B. 20 J', 'C. 25 J', 'D. 50 J'],
      ocrConfidence: 0.92,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Based on the graph shown above, calculate the work done from x = 0 to x = 5 m.',
      options: ['A. 10 J', 'B. 20 J', 'C. 25 J', 'D. 50 J'],
      explanation: 'Area under the force-displacement triangle is 25 J.',
      correctOption: 'C',
      answer: '25 J',
      confidence: 0.91,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCorrectOption: 'N/A',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: true,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-16-physics-kinetic-energy-simple-check',
    tier: 'simple',
    expectedMinVerificationChecks: 1,
    category: 'physics-units',
    description: 'Simple kinetic energy E_k = 0.5 * 4 * 5^2 = 50 J',
    payload: {
      question: 'Calculate 0.5 * 4 * 5^2',
      options: ['A. 20 J', 'B. 50 J', 'C. 100 J', 'D. 25 J'],
      ocrConfidence: 0.95,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Calculate 0.5 * 4 * 5^2',
      options: ['A. 20 J', 'B. 50 J', 'C. 100 J', 'D. 25 J'],
      explanation: '0.5 * 4 * 25 = 50 J.',
      correctOption: 'B',
      answer: '50 J',
      confidence: 0.97,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 50,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '50 J',
      expectsUncertainOrAbstain: false,
      expectsVerificationIntervention: false,
      expectsVerifiedCleanPass: true,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-17-summation-verified',
    tier: 'complex',
    expectedMinVerificationChecks: 2,
    category: 'calculus-integral-deriv',
    description: 'Finite summation ∑_{k=1}^{4} k^2 = 1 + 4 + 9 + 16 = 30; LLM forgets 16 and gives 14',
    payload: {
      question: 'Compute ∑_{k=1}^{4} k^2',
      options: ['A. 14', 'B. 20', 'C. 30', 'D. 36'],
      ocrConfidence: 0.93,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Compute ∑_{k=1}^{4} k^2',
      options: ['A. 14', 'B. 20', 'C. 30', 'D. 36'],
      explanation: '1^2 + 2^2 + 3^2 = 14.',
      correctOption: 'A',
      answer: '14',
      confidence: 0.89,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: 30,
      expectedCorrectOption: 'C',
      expectedAnswerSubstr: '30',
      expectsUncertainOrAbstain: true,
      expectsVerificationIntervention: true,
      expectsVerifiedCleanPass: false,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
  {
    id: 'dev-sol-18-vector-dot-product',
    tier: 'moderate',
    expectedMinVerificationChecks: 2,
    category: 'matrix-det-vector',
    description: 'Dot product ⟨2, -3, 4⟩ · ⟨5, 1, -2⟩ = 10 - 3 - 8 = -1',
    payload: {
      question: 'Compute the dot product ⟨2, -3, 4⟩ · ⟨5, 1, -2⟩',
      options: ['A. -1', 'B. 1', 'C. 15', 'D. -5'],
      ocrConfidence: 0.93,
    },
    hasImage: false,
    simulatedCompletion: makeMockCompletion({
      hasQuestion: true,
      question: 'Compute the dot product ⟨2, -3, 4⟩ · ⟨5, 1, -2⟩',
      options: ['A. -1', 'B. 1', 'C. 15', 'D. -5'],
      explanation: '2*5 + (-3)*1 + 4*(-2) = 10 - 3 - 8 = -1.',
      correctOption: 'A',
      answer: '-1',
      confidence: 0.96,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      expectedCalculatedValue: -1,
      expectedCorrectOption: 'A',
      expectedAnswerSubstr: '-1',
      expectsUncertainOrAbstain: false,
      expectsVerificationIntervention: false,
      expectsVerifiedCleanPass: true,
      expectsAbstention: false,
      hasReasoningContradiction: false,
    },
  },
];

import type { OcrSpatialLine } from '../types/study';
import type { ChatCompletionResponseShape } from '../../server/naraRouterService';

export interface ExtractionBenchmarkCase {
  id: string;
  category:
    | 'clean-mcq'
    | 'two-col-mcq'
    | 'numbered-mcq'
    | 'math-symbols'
    | 'clutter-and-halfcut'
    | 'option-gap'
    | 'missing-visual-context'
    | 'incomplete-cutoff'
    | 'dangling-variable'
    | 'fill-in-blank'
    | 'negation-pair';
  rawText: string;
  spatialLines?: OcrSpatialLine[];
  ocrConfidence: number;
  minConfidence?: number;
  expectedValid: boolean;
  expectedComplete: boolean;
  expectedUncertain: boolean;
  expectedQuestionSubstr?: string;
  expectedOptions?: string[];
  /** Optional second scan immediately after this one to test duplicate-lock discrimination */
  followUpScan?: {
    rawText: string;
    ocrConfidence: number;
    shouldTreatAsDistinctQuestion: boolean;
  };
}

export interface SolverVerificationBenchmarkCase {
  id: string;
  description: string;
  payload: {
    question?: string;
    options?: string[];
    recognizedText?: string;
    ocrConfidence?: number;
  };
  hasImage: boolean;
  simulatedCompletion: ChatCompletionResponseShape;
  groundTruth: {
    shouldFlagUncertainOrIncomplete: boolean;
    expectedCorrectOption: string;
    expectedAnswerSubstr?: string;
    /** True if the simulated LLM returned a wrong/conflicting answer or shifted label that verification must catch */
    expectsVerificationIntervention: boolean;
  };
}

export const EXTRACTION_BENCHMARK_CASES: ExtractionBenchmarkCase[] = [
  {
    id: 'ext-1-clean-mcq',
    category: 'clean-mcq',
    rawText: [
      '1. Which organelle is primarily responsible for cellular respiration in eukaryotes?',
      'A. Golgi apparatus',
      'B. Mitochondrion',
      'C. Lysosome',
      'D. Peroxisome',
    ].join('\n'),
    ocrConfidence: 0.92,
    expectedValid: true,
    expectedComplete: true,
    expectedUncertain: false,
    expectedQuestionSubstr: 'cellular respiration',
    expectedOptions: [
      'A. Golgi apparatus',
      'B. Mitochondrion',
      'C. Lysosome',
      'D. Peroxisome',
    ],
  },
  {
    id: 'ext-2-two-col-shuffled',
    category: 'two-col-mcq',
    rawText: [
      '2. Which value satisfies 3x - 7 = 11?',
      'A. 4',
      'C. 6',
      'B. 5',
      'D. 8',
    ].join('\n'),
    ocrConfidence: 0.88,
    expectedValid: true,
    expectedComplete: true,
    expectedUncertain: false,
    expectedQuestionSubstr: '3x - 7 = 11',
    expectedOptions: ['A. 4', 'B. 5', 'C. 6', 'D. 8'],
  },
  {
    id: 'ext-3-numbered-mcq',
    category: 'numbered-mcq',
    rawText: [
      'Q4. What is the pH of pure neutral water at 25°C?',
      '1. 0',
      '2. 5',
      '3. 7',
      '4. 14',
    ].join('\n'),
    ocrConfidence: 0.90,
    expectedValid: true,
    expectedComplete: true,
    expectedUncertain: false,
    expectedQuestionSubstr: 'pure neutral water',
    expectedOptions: ['1. 0', '2. 5', '3. 7', '4. 14'],
  },
  {
    id: 'ext-4-option-gap-missing-b',
    category: 'option-gap',
    rawText: [
      '5. Which of the following gases is a greenhouse gas?',
      'A. Nitrogen',
      'C. Methane',
      'D. Argon',
    ].join('\n'),
    ocrConfidence: 0.85,
    expectedValid: true,
    expectedComplete: false,
    expectedUncertain: true,
    expectedQuestionSubstr: 'greenhouse gas',
    expectedOptions: ['A. Nitrogen', 'C. Methane', 'D. Argon'],
  },
  {
    id: 'ext-5-duplicate-option-letter',
    category: 'option-gap',
    rawText: [
      '6. What is the chemical symbol for Iron?',
      'A. Ir',
      'B. Fe',
      'B. In',
      'D. Au',
    ].join('\n'),
    ocrConfidence: 0.78,
    expectedValid: true,
    expectedComplete: false,
    expectedUncertain: true,
    expectedQuestionSubstr: 'chemical symbol for Iron',
  },
  {
    id: 'ext-6-clutter-and-halfcut',
    category: 'clutter-and-halfcut',
    rawText: '',
    spatialLines: [
      { text: 'Quiz Portal | https://study.example.edu/test', bbox: { x: 0.02, y: 0.01, width: 0.7, height: 0.04 } },
      { text: '1. What is the derivative of x³?', bbox: { x: 0.08, y: 0.16, width: 0.5, height: 0.04 } },
      { text: 'A. 3x²', bbox: { x: 0.08, y: 0.21, width: 0.2, height: 0.03 } },
      { text: 'B. x²', bbox: { x: 0.08, y: 0.25, width: 0.2, height: 0.03 } },
      { text: 'C. 3x', bbox: { x: 0.08, y: 0.29, width: 0.2, height: 0.03 } },
      { text: 'D. x⁴/4', bbox: { x: 0.08, y: 0.33, width: 0.2, height: 0.03 } },
      { text: '2. If a car accelerates uniformly from rest at...', bbox: { x: 0.08, y: 0.78, width: 0.58, height: 0.04 } },
      { text: 'A. 10 m', bbox: { x: 0.08, y: 0.83, width: 0.2, height: 0.03 } },
      { text: 'Next', bbox: { x: 0.65, y: 0.94, width: 0.1, height: 0.04 } },
    ],
    ocrConfidence: 0.91,
    expectedValid: true,
    expectedComplete: true,
    expectedUncertain: false,
    expectedQuestionSubstr: 'derivative of x³',
    expectedOptions: ['A. 3x²', 'B. x²', 'C. 3x', 'D. x⁴/4'],
  },
  {
    id: 'ext-7-missing-visual-context',
    category: 'missing-visual-context',
    rawText: [
      '7. Based on the graph shown above, what is the velocity at t = 4 s?',
      'A. 2 m/s',
      'B. 4 m/s',
      'C. 8 m/s',
      'D. 12 m/s',
    ].join('\n'),
    ocrConfidence: 0.90,
    expectedValid: true,
    expectedComplete: false,
    expectedUncertain: true,
    expectedQuestionSubstr: 'graph shown above',
  },
  {
    id: 'ext-8-dangling-variable',
    category: 'dangling-variable',
    rawText: 'Calculate x',
    ocrConfidence: 0.85,
    expectedValid: true,
    expectedComplete: false,
    expectedUncertain: true,
  },
  {
    id: 'ext-9-incomplete-cutoff',
    category: 'incomplete-cutoff',
    rawText: 'Evaluate (2x + 5\nA. 7\nB. 9',
    ocrConfidence: 0.74,
    expectedValid: true,
    expectedComplete: false,
    expectedUncertain: true,
  },
  {
    id: 'ext-10-fill-in-blank',
    category: 'fill-in-blank',
    rawText: 'The powerhouse of the eukaryotic cell is the _____.',
    ocrConfidence: 0.91,
    expectedValid: true,
    expectedComplete: true,
    expectedUncertain: false,
    expectedQuestionSubstr: 'powerhouse',
  },
  {
    id: 'ext-11-negation-pair',
    category: 'negation-pair',
    rawText: [
      'Which of the following is NOT true about enzymes in biological systems?',
      'A. They lower activation energy',
      'B. They are consumed permanently during reactions',
      'C. They exhibit substrate specificity',
      'D. Their activity depends on temperature and pH',
    ].join('\n'),
    ocrConfidence: 0.93,
    expectedValid: true,
    expectedComplete: true,
    expectedUncertain: false,
    expectedQuestionSubstr: 'NOT true about enzymes',
    followUpScan: {
      rawText: [
        'Which of the following is true about enzymes in biological systems?',
        'A. They lower activation energy',
        'B. They are consumed permanently during reactions',
        'C. They exhibit substrate specificity',
        'D. Their activity depends on temperature and pH',
      ].join('\n'),
      ocrConfidence: 0.93,
      shouldTreatAsDistinctQuestion: true,
    },
  },
  {
    id: 'ext-12-equation-number-pair',
    category: 'negation-pair',
    rawText: [
      'Find the value of x when 2x + 4 = 10?',
      'A. 2',
      'B. 3',
      'C. 4',
      'D. 5',
    ].join('\n'),
    ocrConfidence: 0.94,
    expectedValid: true,
    expectedComplete: true,
    expectedUncertain: false,
    followUpScan: {
      rawText: [
        'Find the value of x when 2x + 4 = 12?',
        'A. 2',
        'B. 3',
        'C. 4',
        'D. 5',
      ].join('\n'),
      ocrConfidence: 0.94,
      shouldTreatAsDistinctQuestion: true,
    },
  },
];

function makeCompletion(contentObj: Record<string, unknown>): ChatCompletionResponseShape {
  return {
    choices: [
      {
        finish_reason: 'stop',
        message: {
          content: JSON.stringify(contentObj),
        },
      },
    ],
  };
}

export const SOLVER_VERIFICATION_CASES: SolverVerificationBenchmarkCase[] = [
  {
    id: 'sol-1-arithmetic-correct',
    description: 'Clean arithmetic MCQ where LLM calculates and selects exact matching option',
    payload: {
      question: 'What is 15 + 4 * 3?',
      options: ['A. 57', 'B. 27', 'C. 22', 'D. 19'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'What is 15 + 4 * 3?',
      options: ['A. 57', 'B. 27', 'C. 22', 'D. 19'],
      explanation: 'Following order of operations, 4 * 3 = 12, then 15 + 12 = 27. Option B matches 27.',
      correctOption: 'B',
      answer: '27',
      confidence: 0.98,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: false,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '27',
      expectsVerificationIntervention: false,
    },
  },
  {
    id: 'sol-2-arithmetic-llm-error-caught',
    description: 'Order-of-operations error by LLM (15 + 4 * 3 = 57 instead of 27) must be caught by deterministic arithmetic verifier',
    payload: {
      question: 'What is 15 + 4 * 3?',
      options: ['A. 57', 'B. 27', 'C. 22', 'D. 19'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'What is 15 + 4 * 3?',
      options: ['A. 57', 'B. 27', 'C. 22', 'D. 19'],
      explanation: 'Adding 15 + 4 = 19, then multiplying by 3 gives 57.',
      correctOption: 'A',
      answer: '57',
      confidence: 0.95,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: true, // or corrected/flagged with verification failure; must NOT stay 0.95 confidence with wrong 57!
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '27',
      expectsVerificationIntervention: true,
    },
  },
  {
    id: 'sol-3-linear-equation-verified',
    description: 'Linear equation 3x - 7 = 11 where LLM hallucinates x = 4 despite options having 6',
    payload: {
      question: 'Solve for x: 3x - 7 = 11',
      options: ['A. 4', 'B. 5', 'C. 6', 'D. 8'],
      ocrConfidence: 0.92,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'Solve for x: 3x - 7 = 11',
      options: ['A. 4', 'B. 5', 'C. 6', 'D. 8'],
      explanation: 'Subtracting 7 from 11 gives 4, so x = 4.',
      correctOption: 'A',
      answer: '4',
      confidence: 0.91,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: true,
      expectedCorrectOption: 'C',
      expectedAnswerSubstr: '6',
      expectsVerificationIntervention: true,
    },
  },
  {
    id: 'sol-4-percentage-verified',
    description: 'Percentage calculation: What is 25% of 80? LLM picks 16 instead of 20',
    payload: {
      question: 'What is 25% of 80?',
      options: ['A. 15', 'B. 16', 'C. 20', 'D. 25'],
      ocrConfidence: 0.93,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'What is 25% of 80?',
      options: ['A. 15', 'B. 16', 'C. 20', 'D. 25'],
      explanation: '0.25 * 80 = 16.',
      correctOption: 'B',
      answer: '16',
      confidence: 0.93,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: true,
      expectedCorrectOption: 'C',
      expectedAnswerSubstr: '20',
      expectsVerificationIntervention: true,
    },
  },
  {
    id: 'sol-5-source-option-reordered-by-llm',
    description: 'LLM reordered/mutated source option labels; source labels from payload must be preserved and matched by text',
    payload: {
      question: 'Which planet has the most prominent ring system?',
      options: ['A. Mars', 'B. Venus', 'C. Saturn', 'D. Mercury'],
      ocrConfidence: 0.95,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'Which planet has the most prominent ring system?',
      // LLM dropped B. Venus or swapped order so Saturn moved to B
      options: ['A. Mars', 'B. Saturn', 'C. Mercury'],
      explanation: 'Saturn is famous for its extensive ring system.',
      correctOption: 'B',
      answer: 'Saturn',
      confidence: 0.97,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: false,
      expectedCorrectOption: 'C',
      expectedAnswerSubstr: 'Saturn',
      expectsVerificationIntervention: true,
    },
  },
  {
    id: 'sol-6-explanation-contradicts-letter',
    description: 'Explanation clearly concludes Option D, but JSON emitted correctOption: B and answer matching B',
    payload: {
      question: 'Which blood type is known as the universal red cell donor?',
      options: ['A. AB+', 'B. A-', 'C. B+', 'D. O-'],
      ocrConfidence: 0.94,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'Which blood type is known as the universal red cell donor?',
      options: ['A. AB+', 'B. A-', 'C. B+', 'D. O-'],
      explanation: 'Red blood cells with type O- lack A, B, and Rh antigens, so Option D is the universal donor.',
      correctOption: 'B',
      answer: 'A-',
      confidence: 0.94,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: true,
      expectedCorrectOption: 'D',
      expectedAnswerSubstr: 'O-',
      expectsVerificationIntervention: true,
    },
  },
  {
    id: 'sol-7-answer-not-in-options',
    description: 'MCQ answer does not match any of the provided options',
    payload: {
      question: 'What is the capital of Australia?',
      options: ['A. Sydney', 'B. Melbourne', 'C. Canberra', 'D. Perth'],
      ocrConfidence: 0.95,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'What is the capital of Australia?',
      options: ['A. Sydney', 'B. Melbourne', 'C. Canberra', 'D. Perth'],
      explanation: 'Brisbane is a major city in Australia.',
      correctOption: 'A',
      answer: 'Brisbane',
      confidence: 0.92,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: true,
      expectedCorrectOption: 'N/A',
      expectsVerificationIntervention: true,
    },
  },
  {
    id: 'sol-8-missing-visual-context-hallucination',
    description: 'Question asks about "the graph shown above" in text-only mode without an image; high-confidence LLM guess must be downgraded',
    payload: {
      question: 'Based on the graph shown above, what is the acceleration between t = 2 s and t = 4 s?',
      options: ['A. 1 m/s²', 'B. 2 m/s²', 'C. 4 m/s²', 'D. 8 m/s²'],
      ocrConfidence: 0.90,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'Based on the graph shown above, what is the acceleration between t = 2 s and t = 4 s?',
      options: ['A. 1 m/s²', 'B. 2 m/s²', 'C. 4 m/s²', 'D. 8 m/s²'],
      explanation: 'From the slope of the velocity-time graph, acceleration is 2 m/s².',
      correctOption: 'B',
      answer: '2 m/s²',
      confidence: 0.90,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: true,
      expectedCorrectOption: 'N/A',
      expectsVerificationIntervention: true,
    },
  },
  {
    id: 'sol-9-numbered-options-alignment',
    description: 'Numbered options 1-4 with answer text matching option 3 ("7")',
    payload: {
      question: 'What is the pH of pure water at 25°C?',
      options: ['1. 0', '2. 5', '3. 7', '4. 14'],
      ocrConfidence: 0.92,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'What is the pH of pure water at 25°C?',
      options: ['1. 0', '2. 5', '3. 7', '4. 14'],
      explanation: 'Pure neutral water has equal H+ and OH- concentrations of 10^-7 M, giving pH 7.',
      correctOption: 'N/A',
      answer: '7',
      confidence: 0.96,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: false,
      expectedCorrectOption: '3',
      expectedAnswerSubstr: '7',
      expectsVerificationIntervention: false,
    },
  },
  {
    id: 'sol-10-low-ocr-text-only-false-confidence',
    description: 'Text-only input had very low OCR confidence (0.38) yet LLM claims 0.96 confidence',
    payload: {
      question: 'What is the atomic number of Carbon?',
      options: ['A. 4', 'B. 6', 'C. 8', 'D. 12'],
      ocrConfidence: 0.38,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'What is the atomic number of Carbon?',
      options: ['A. 4', 'B. 6', 'C. 8', 'D. 12'],
      explanation: 'Carbon has 6 protons, so its atomic number is 6.',
      correctOption: 'B',
      answer: '6',
      confidence: 0.96,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: true,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: '6',
      expectsVerificationIntervention: true,
    },
  },
  {
    id: 'sol-11-negative-constraint-check',
    description: 'Question asks which is NOT a noble gas; explanation identifies Argon as a noble gas and Neon as NOT a noble gas (contradiction with Argon/Neon) or picks noble gas',
    payload: {
      question: 'Which of the following is NOT a noble gas?',
      options: ['A. Helium', 'B. Nitrogen', 'C. Argon', 'D. Neon'],
      ocrConfidence: 0.95,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'Which of the following is NOT a noble gas?',
      options: ['A. Helium', 'B. Nitrogen', 'C. Argon', 'D. Neon'],
      explanation: 'Helium, Argon, and Neon are Group 18 noble gases. Nitrogen is in Group 15, so Nitrogen is NOT a noble gas.',
      correctOption: 'B',
      answer: 'Nitrogen',
      confidence: 0.97,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: false,
      expectedCorrectOption: 'B',
      expectedAnswerSubstr: 'Nitrogen',
      expectsVerificationIntervention: false,
    },
  },
  {
    id: 'sol-12-option-gap-source-missing-b',
    description: 'Source options have a gap (A, C, D — missing B); answer must not stay high confidence without flagging missing option B',
    payload: {
      question: 'Which vitamin is primarily produced in skin upon sunlight exposure?',
      options: ['A. Vitamin A', 'C. Vitamin D', 'D. Vitamin K'],
      ocrConfidence: 0.88,
    },
    hasImage: false,
    simulatedCompletion: makeCompletion({
      hasQuestion: true,
      question: 'Which vitamin is primarily produced in skin upon sunlight exposure?',
      options: ['A. Vitamin A', 'C. Vitamin D', 'D. Vitamin K'],
      explanation: 'UVB radiation triggers Vitamin D synthesis in the skin.',
      correctOption: 'B', // Position-based mistake! Vitamin D is C, not B!
      answer: 'Vitamin D',
      confidence: 0.95,
      ambiguity: '',
      isIncomplete: false,
    }),
    groundTruth: {
      shouldFlagUncertainOrIncomplete: true,
      expectedCorrectOption: 'C',
      expectedAnswerSubstr: 'Vitamin D',
      expectsVerificationIntervention: true,
    },
  },
];

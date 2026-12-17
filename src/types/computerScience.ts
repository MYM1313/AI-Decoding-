export type ComputerScienceSubject =
  | 'computer-fundamentals'
  | 'ms-office'
  | 'networking'
  | 'c-cpp-programming'
  | 'java-fundamentals';

export type ProgrammingLanguage = 'c' | 'cpp' | 'java' | 'general';

export interface SymbolReferenceItem {
  symbol: string;
  name: string;
  category: 'operator' | 'syntax' | 'structure' | 'keyword';
  language: ProgrammingLanguage;
  description: string;
  example: string;
  commonConfusion?: string;
}

export interface SymbolConfusionTestCase {
  id: string;
  symbolA: string;
  symbolB: string;
  language: ProgrammingLanguage;
  title: string;
  description: string;
  codeSnippetA: string;
  codeSnippetB: string;
  outputA: string;
  outputB: string;
  explanation: string;
}

export interface CsPracticeQuestion {
  id: string;
  subject: ComputerScienceSubject;
  language?: ProgrammingLanguage;
  tier: 'simple' | 'moderate' | 'complex';
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  isHoldout?: boolean;
}

export interface CsValidationReport {
  questionId: string;
  subject: ComputerScienceSubject;
  language: ProgrammingLanguage;
  isCorrect: boolean;
  selectedOption: string;
  expectedOption: string;
  analysisTrace: string[];
  checksPerformed: string[];
  verified: boolean;
  confidence: number;
}

export interface CsAccuracyMetrics {
  subjectKnowledgeAccuracy: number;
  symbolDistinctionAccuracy: number;
  syntaxInterpretationAccuracy: number;
  operatorPrecedenceAccuracy: number;
  outputPredictionAccuracy: number;
  finalAnswerCorrectness: number;
  optionConsistency: number;
  verificationEffectiveness: number;
  falseConfidenceRate: number;
  totalTested: number;
  passedCount: number;
}

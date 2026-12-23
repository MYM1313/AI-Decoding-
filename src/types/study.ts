export type AppView = 'home' | 'scanner' | 'history' | 'settings' | 'companion';

export type AnalysisMode = 'smart-hybrid' | 'text-only' | 'vision-fallback';

export interface ScanRegion {
  /** Normalized left offset (0..1) inside the visible video preview */
  x: number;
  /** Normalized top offset (0..1) inside the visible video preview */
  y: number;
  /** Normalized width (0.25..1) */
  width: number;
  /** Normalized height (0.2..1) */
  height: number;
}

export type ScannerPipelineStatus =
  | 'idle'
  | 'camera-starting'
  | 'camera-ready'
  | 'watching-scene'
  | 'stabilizing'
  | 'capturing-frame'
  | 'ocr-scanning'
  | 'processing-question'
  | 'preparing-explanation'
  | 'completed'
  | 'locked-waiting-next'
  | 'no-question-in-view'
  | 'duplicate'
  | 'throttled'
  | 'limit-reached'
  | 'offline'
  | 'network-error'
  | 'quota-exceeded'
  | 'paused'
  | 'error';

export interface NormalizedBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrSpatialLine {
  text: string;
  bbox?: NormalizedBoundingBox;
  confidence?: number;
}

export interface ParsedQuestionItem {
  question: string;
  options: string[];
  isComplete: boolean;
  bbox?: NormalizedBoundingBox;
}

export interface SolvedQuestionItem {
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
}

export type InputUncertaintyKind =
  | 'clearly-recognized'
  | 'partially-recognized'
  | 'ambiguous-symbols'
  | 'missing-information'
  | 'multiple-valid-interpretations'
  | 'requires-unavailable-context';

export interface VerificationSummary {
  complexity: 'simple' | 'moderate' | 'complex';
  checksPerformed: string[];
  verified: boolean;
  abstained: boolean;
  inputClassification: InputUncertaintyKind;
}

export interface ParsedMcqQuestion {
  rawText: string;
  normalizedText: string;
  question: string;
  options: string[];
  confidence: number; // 0..1
  isValidPracticeQuestion: boolean;
  isUncertain: boolean;
  isIncomplete: boolean;
  inputClassification?: InputUncertaintyKind;
  uncertaintyReasons: string[];
  validationError?: string;
  fingerprint: string;
  completeQuestions?: ParsedQuestionItem[];
  discardedFragmentCount?: number;
  questionFocusBox?: NormalizedBoundingBox;
}

export interface TokenUsageSummary {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type RoutingTier = 'instant-local' | 'fast-easy' | 'balanced-moderate' | 'deep-math';

export interface AnalyzeResponse {
  hasQuestion: boolean;
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity: string;
  isIncomplete: boolean;
  items?: SolvedQuestionItem[];
  verification?: VerificationSummary;
  provider?: 'nararouter' | 'local-fast-path';
  routingTier?: RoutingTier;
  apiKeyId?: string;
  apiKeyLabel?: string;
  modelUsed?: string;
  usage?: TokenUsageSummary | null;
}

export interface PracticeResultRecord {
  id: string;
  fingerprint: string;
  question: string;
  recognizedText?: string;
  ocrConfidence?: number;
  sourceMode?: 'ocr-text' | 'vision-crop' | 'manual' | 'cached';
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity?: string;
  isIncomplete?: boolean;
  items?: SolvedQuestionItem[];
  verification?: VerificationSummary;
  provider?: 'nararouter' | 'local-fast-path';
  routingTier?: RoutingTier;
  apiKeyId?: string;
  apiKeyLabel?: string;
  modelUsed?: string;
  usage?: TokenUsageSummary | null;
  processingDurationMs: number;
  estimatedDurationSeconds?: number;
  countdownStartedAt?: string;
  timestamp: string;
  savedImageDataUrl?: string;
}

export interface ScannerSettings {
  samplingIntervalMs: number;
  minOcrConfidence: number;
  maxRequestsPerSession: number;
  cooldownMs: number;
  imageMaxDimension: number;
  retainImagesOnRequest: boolean;
  changeSensitivity: number;
  analysisMode: AnalysisMode;
  maxOutputTokens: number;
  scanRegion: ScanRegion;
  optionDisplayLayout?: 'vertical-pairs' | 'horizontal-pairs' | 'stacked';
  companionPairingCode?: string;
  privacyBlocklist?: string;
  settingsVersion?: number;
}

export interface UsageStats {
  sessionRequests: number;
  totalCachedHits: number;
  lastRequestTimestamp: number;
}

export interface PipelineDiagnostics {
  cameraState: string;
  videoResolution: string;
  detectorState: string;
  lastSceneDelta: number | null;
  lastCaptureSizeKb: number | null;
  lastOcrConfidence: number | null;
  lastOcrDurationMs: number | null;
  apiHealthOk: boolean | null;
  apiConfigured: boolean | null;
  lastApiDurationMs: number | null;
  lastApiStatus: string;
}

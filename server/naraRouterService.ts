import type { RoutingTier, VerificationSummary } from '../src/types/study.ts';
import {
  classifyAiRoutingTier,
  classifyQuestionComplexity,
  isMathOrSymbolicComplex,
  parseOptionLabelAndBody,
  reconcileSourceOptions,
  sortOptionsChronologically,
  trySolveDeterministicFastPath,
  verifyPracticeAnalysis,
} from './practiceVerifier.ts';
import {
  globalNaraRouterLimiter,
  RateLimitExceededError,
  resolveConfiguredRpmLimit,
  type NaraRouterRateLimiter,
} from './naraRouterLimiter.ts';
import {
  extractProviderQuotaHeaders,
  globalNaraRouterKeyPool,
  sanitizeSecretMessage,
  type NaraRouterKeyPool,
  type NaraRouterUsageDelta,
} from './naraRouterPool.ts';

export interface AnalyzeRequestPayload {
  question?: string;
  options?: string[];
  recognizedText?: string;
  ocrConfidence?: number;
  imageBase64?: string;
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
  maxOutputTokens?: number;
}

export interface SolvedQuestionItemPayload {
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
}

export interface AnalyzeResponsePayload {
  hasQuestion: boolean;
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity: string;
  isIncomplete: boolean;
  items?: SolvedQuestionItemPayload[];
  verification?: VerificationSummary;
  provider?: 'nararouter' | 'local-fast-path';
  routingTier?: RoutingTier;
  apiKeyId?: string;
  apiKeyLabel?: string;
  modelUsed?: string;
  usage?: NaraRouterUsageDelta | null;
}

export interface NaraRouterRuntimeConfig {
  baseUrl: string;
  model: string;
  visionModel: string;
  fastModel?: string;
  reasoningModel?: string;
  fallbackModel?: string;
  timeoutMs: number;
  rpmLimit: number;
}

export const DEFAULT_NARAROUTER_BASE_URL = 'https://router.bynara.id/v1';
export const DEFAULT_NARAROUTER_MODEL = 'glm-5.3-flash-free';
export const DEFAULT_NARAROUTER_VISION_MODEL = 'glm-5.3-flash-free';
export const DEFAULT_NARAROUTER_FAST_MODEL = 'glm-5.3-flash-free';
export const DEFAULT_NARAROUTER_REASONING_MODEL = 'glm-5.3-flash-free';
export const DEFAULT_NARAROUTER_FALLBACK_MODEL = 'mistral-medium-free';
export const DEFAULT_NARAROUTER_TIMEOUT_MS = 26000;
export const MAX_NARAROUTER_TIMEOUT_MS = 32000;
export const BACKEND_TOTAL_BUDGET_MS = 26000;
export const NODE_BACKEND_TOTAL_BUDGET_MS = 48000;
export const MAX_OUTPUT_TOKENS_CEILING = 1600;

export function getBackendTotalBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  return env.VERCEL === '1' ? BACKEND_TOTAL_BUDGET_MS : NODE_BACKEND_TOTAL_BUDGET_MS;
}

export type NaraRouterErrorCode =
  | 'API_KEY_MISSING'
  | 'INVALID_CONFIG'
  | 'BAD_REQUEST'
  | 'UNSUPPORTED_IMAGE'
  | 'UNAUTHORIZED'
  | 'PERMISSION_DENIED'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'MODEL_UNAVAILABLE'
  | 'PROVIDER_UNAVAILABLE'
  | 'AI_UPSTREAM_ERROR'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'EMPTY_RESPONSE'
  | 'INVALID_JSON'
  | 'INVALID_RESPONSE_SCHEMA'
  | 'TRUNCATED_RESPONSE'
  | 'MODEL_REFUSAL'
  | 'CLIENT_CANCELLED';

export class NaraRouterServiceError extends Error {
  readonly status: number;
  readonly code: NaraRouterErrorCode | string;
  readonly retryAfterSec?: number;
  readonly timeoutLocation?: string;
  readonly upstreamStatus?: number;
  readonly apiKeyId?: string;
  readonly apiKeyLabel?: string;
  readonly modelUsed?: string;

  constructor(
    message: string,
    status: number,
    code: NaraRouterErrorCode | string,
    retryAfterSec?: number,
    meta?: {
      timeoutLocation?: string;
      upstreamStatus?: number;
      apiKeyId?: string;
      apiKeyLabel?: string;
      modelUsed?: string;
    }
  ) {
    super(sanitizeSecretMessage(message));
    this.name = 'NaraRouterServiceError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
    this.timeoutLocation = meta?.timeoutLocation;
    this.upstreamStatus = meta?.upstreamStatus;
    this.apiKeyId = meta?.apiKeyId;
    this.apiKeyLabel = meta?.apiKeyLabel;
    this.modelUsed = meta?.modelUsed;
  }
}

export function sanitizeUpstreamMessage(raw: string): string {
  return sanitizeSecretMessage(raw);
}

function normalizeBaseUrl(rawUrl?: string): string {
  const candidate = rawUrl?.trim() || DEFAULT_NARAROUTER_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new NaraRouterServiceError(
      'NARAROUTER_API_BASE_URL is not a valid URL.',
      500,
      'INVALID_CONFIG'
    );
  }

  const isLocalHost =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHost)) {
    throw new NaraRouterServiceError(
      'NARAROUTER_API_BASE_URL must use HTTPS (or HTTP for localhost gateways).',
      500,
      'INVALID_CONFIG'
    );
  }

  return parsed
    .toString()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '');
}

export function isNaraRouterConfigured(pool: NaraRouterKeyPool = globalNaraRouterKeyPool): boolean {
  return pool.getConfiguredCount() > 0;
}

function isRunningUnderUnitTest(hasMockFetch?: boolean): boolean {
  return (
    Boolean(hasMockFetch) ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.argv.includes('--test') ||
    process.execArgv.includes('--test')
  );
}

export function getNaraRouterConfig(
  env: NodeJS.ProcessEnv = process.env
): NaraRouterRuntimeConfig {
  const baseUrl = normalizeBaseUrl(env.NARAROUTER_API_BASE_URL);

  const rawModel = env.NARAROUTER_MODEL?.trim() || '';
  const model = !rawModel || /^https?:\/\//i.test(rawModel) ? DEFAULT_NARAROUTER_MODEL : rawModel;

  const rawVisionModel = env.NARAROUTER_VISION_MODEL?.trim() || '';
  const visionModel =
    !rawVisionModel || /^https?:\/\//i.test(rawVisionModel)
      ? rawModel && !/^https?:\/\//i.test(rawModel)
        ? model
        : DEFAULT_NARAROUTER_VISION_MODEL
      : rawVisionModel;

  const rawFastModel = env.NARAROUTER_FAST_MODEL;
  let fastModel: string | undefined;
  if (rawFastModel === undefined) {
    fastModel =
      !rawModel || model === DEFAULT_NARAROUTER_MODEL
        ? DEFAULT_NARAROUTER_FAST_MODEL
        : model;
  } else {
    const trimmedFast = rawFastModel.trim();
    fastModel =
      !trimmedFast || trimmedFast.toLowerCase() === 'none' || /^https?:\/\//i.test(trimmedFast)
        ? undefined
        : trimmedFast;
  }

  const rawReasoningModel = env.NARAROUTER_REASONING_MODEL;
  let reasoningModel: string | undefined;
  if (rawReasoningModel === undefined) {
    reasoningModel =
      !rawModel || model === DEFAULT_NARAROUTER_MODEL
        ? DEFAULT_NARAROUTER_REASONING_MODEL
        : model;
  } else {
    const trimmedReason = rawReasoningModel.trim();
    reasoningModel =
      !trimmedReason ||
      trimmedReason.toLowerCase() === 'none' ||
      /^https?:\/\//i.test(trimmedReason)
        ? undefined
        : trimmedReason;
  }

  const rawFallbackModel = env.NARAROUTER_FALLBACK_MODEL;
  let fallbackModel: string | undefined;
  if (rawFallbackModel === undefined) {
    fallbackModel = DEFAULT_NARAROUTER_FALLBACK_MODEL;
  } else {
    const trimmedFb = rawFallbackModel.trim();
    fallbackModel =
      !trimmedFb || trimmedFb.toLowerCase() === 'none' || /^https?:\/\//i.test(trimmedFb)
        ? undefined
        : trimmedFb;
  }

  const parsedTimeout = Number(env.NARAROUTER_REQUEST_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout)
    ? Math.max(5000, Math.min(MAX_NARAROUTER_TIMEOUT_MS, Math.round(parsedTimeout)))
    : DEFAULT_NARAROUTER_TIMEOUT_MS;

  const rpmLimit = resolveConfiguredRpmLimit(env);

  return {
    baseUrl,
    model,
    visionModel,
    ...(fastModel ? { fastModel } : {}),
    ...(reasoningModel ? { reasoningModel } : {}),
    ...(fallbackModel ? { fallbackModel } : {}),
    timeoutMs,
    rpmLimit,
  };
}

export function extractRetryAfterSec(
  headers?: Headers | Record<string, string | undefined> | null
): number | undefined {
  if (!headers) return undefined;
  let raw: string | undefined;
  if (typeof (headers as Headers).get === 'function') {
    raw =
      (headers as Headers).get('retry-after') ??
      (headers as Headers).get('Retry-After') ??
      undefined;
  } else {
    const rec = headers as Record<string, string | undefined>;
    raw = rec['retry-after'] ?? rec['Retry-After'];
  }

  if (!raw) return undefined;
  const trimmed = raw.trim();
  const asSec = Number(trimmed);
  if (Number.isFinite(asSec) && asSec > 0) {
    return Math.ceil(asSec);
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    const diffSec = Math.ceil((asDate - Date.now()) / 1000);
    if (diffSec > 0) return diffSec;
  }
  return undefined;
}

const FAST_SYSTEM_PROMPT = [
  'Fast academic question solver. Output strict JSON only, no markdown fences:',
  '{"hasQuestion":boolean,"question":string,"options":string[],"correctOption":string,"answer":string,"confidence":number,"ambiguity":string,"isIncomplete":boolean}',
  'Rules:',
  '- Silently verify wording, grammar (a/an sound, subject-verb), and exact option match before JSON.',
  '- Do NOT generate any explanation or reasoning prose.',
  '- Always pick the single best correctOption (A-F or 1-6) and copy its exact text into answer whenever options exist, even at low confidence (0.01-0.35). Never output "N/A" when options are visible.',
  '- Preserve wording and option order verbatim; use "" for ambiguity when clear.',
].join('\n');

const SYSTEM_PROMPT = [
  'Academic practice-question solver & OCR parser. Output strict JSON only, no markdown fences:',
  '{"hasQuestion":boolean,"question":string,"options":string[],"correctOption":string,"answer":string,"confidence":number,"ambiguity":string,"isIncomplete":boolean,"items":[{"question":string,"options":string[],"correctOption":string,"answer":string}]}',
  'Rules:',
  '- Silently verify across multiple passes before outputting JSON: (1) re-read the full question, options, and negations (NOT/EXCEPT/FALSE/LEAST); (2) solve independently from scratch, checking signs, units, precedence, grammar/articles (a/an by pronunciation, e.g., "an honorable/hour/honest", "a university/uniform/one-way"), and edge cases; (3) eliminate wrong distractors and verify by substitution or dimensional check; (4) confirm correctOption letter/number matches the exact option text copied into answer.',
  '- Do NOT generate any explanation or reasoning prose.',
  '- Ignore headers, marks (+4/-1), question IDs, browser/UI chrome, and solved answers.',
  '- Ignore ALL repeating diagonal, tilted, or semi-transparent watermark stamps (student names, roll/ID/phone numbers, emails, logos, or tiled background text overlapping the question or options). Never transcribe watermark text into question or options; focus 100% on the dark horizontal question and answer options.',
  '- Split-screen online exam portals (left pane "Question N" + stem, right pane "Select an option" + unlabeled radio-button cards): ignore top exam title/timer/saved/Finish Assessment bar, palette numbers, Revisit Later, Select an option, Clear Response, Previous/Next, and footer/contact/phone lines. Keep the visible question number prefix (e.g. "Question 4: ") in "question", assign the unlabeled right-pane options A, B, C, D (top-to-bottom) in exact order, copy the exact option text into answer, and double-check grammar/subject-verb agreement/articles on fill-in-the-blank stems (treat "____" or blank gaps as the missing word).',
  '- Preserve wording, math signs (+,-,×,÷,=,≠,<,>,≤,≥,±), exponents, subscripts, fractions, and option order/labels (A-F or 1-6) verbatim.',
  '- 1 question: omit "items". 1 full + 1 cut fragment: solve only the full one. 2 complete questions: solve both in "items".',
  '- Always pick the single best correctOption (A-F or 1-6) and exact matching answer whenever options exist, EVEN at very low confidence (0.01-0.35). Never output correctOption="N/A" when options are visible.',
  '- Missing figure/passage, cut text, or blurry/ambiguous symbols (O/0, l/1, 6÷2(1+2)): still output your best option & answer, and set isIncomplete=true, honest low confidence (<=0.35), and brief ambiguity note. Use "" for ambiguity when clear.',
  '- Unreadable/blank/no question: hasQuestion=false, question="", options=[], correctOption="N/A", answer="Your question is not visible. Please move to the next question.", confidence=0.',
].join('\n');

const DEEP_MATH_SYSTEM_PROMPT = `${SYSTEM_PROMPT}\n- Complex quantitative/logic mode: silently verify every algebraic step, sign, unit conversion, and boundary case, and substitute your chosen answer back into the question before outputting JSON.`;

export interface ChatCompletionRequestBody {
  model: string;
  messages: Array<{
    role: 'system' | 'user';
    content:
      | string
      | Array<
          | { type: 'text'; text: string }
          | { type: 'image_url'; image_url: { url: string } }
        >;
  }>;
  max_tokens: number;
  temperature: number;
  top_p: number;
  stream: false;
  response_format?: { type: 'json_object' };
}

export interface ChatCompletionResponseShape {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: unknown;
      refusal?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
    code?: string | number;
    type?: string;
  };
}

export function extractRealUsage(
  completion?: ChatCompletionResponseShape | null
): NaraRouterUsageDelta | null {
  const u = completion?.usage;
  if (!u || typeof u !== 'object') return null;
  const hasPrompt = typeof u.prompt_tokens === 'number' && Number.isFinite(u.prompt_tokens) && u.prompt_tokens >= 0;
  const hasCompletion =
    typeof u.completion_tokens === 'number' && Number.isFinite(u.completion_tokens) && u.completion_tokens >= 0;
  const hasTotal = typeof u.total_tokens === 'number' && Number.isFinite(u.total_tokens) && u.total_tokens >= 0;
  if (!hasPrompt && !hasCompletion && !hasTotal) {
    return null;
  }
  const promptTokens = hasPrompt ? Math.round(u.prompt_tokens!) : 0;
  const completionTokens = hasCompletion ? Math.round(u.completion_tokens!) : 0;
  const totalTokens = hasTotal ? Math.round(u.total_tokens!) : promptTokens + completionTokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
  };
}

export function selectModelForRoutingTier(
  routingTier: Exclude<RoutingTier, 'instant-local'>,
  hasImage: boolean,
  config: Pick<NaraRouterRuntimeConfig, 'model' | 'visionModel' | 'fastModel' | 'reasoningModel'>
): string {
  if (routingTier === 'fast-easy' && !hasImage) {
    return config.fastModel || config.model;
  }
  if (routingTier === 'deep-math') {
    return config.reasoningModel || (hasImage ? config.visionModel || config.model : config.model);
  }
  return hasImage ? config.visionModel || config.model : config.model;
}

export function buildNaraRouterChatPayload(
  payload: AnalyzeRequestPayload,
  config: Pick<NaraRouterRuntimeConfig, 'model' | 'visionModel' | 'fastModel' | 'reasoningModel'>,
  modelOverride?: string
): {
  body: ChatCompletionRequestBody;
  hasImage: boolean;
  selectedModel: string;
  routingTier: Exclude<RoutingTier, 'instant-local'>;
} {
  const hasImage = Boolean(payload.imageBase64 && payload.mimeType);
  const looksMultiQuestion =
    /\bQ2[.:]/i.test(payload.question ?? '') ||
    (payload.options ?? []).some((opt) => /^\[Q2\]/i.test(opt));

  const cleanQuestion = (payload.question?.trim() || payload.recognizedText?.trim() || '');
  const options = payload.options ?? [];
  const routingTier = classifyAiRoutingTier({
    question: cleanQuestion,
    options,
    hasImage,
    looksMultiQuestion,
  });
  const selectedModel =
    modelOverride || selectModelForRoutingTier(routingTier, hasImage, config);

  const isMathComplex =
    !hasImage && !looksMultiQuestion && cleanQuestion
      ? isMathOrSymbolicComplex(cleanQuestion, options)
      : false;

  const inputChars = cleanQuestion.length + options.join(' ').length;
  const echoTokenEstimate = Math.ceil(inputChars / 2.2);

  const fastEasyDefaultTokens =
    inputChars <= 160
      ? Math.min(160, Math.max(96, echoTokenEstimate + 55))
      : Math.min(520, Math.max(160, echoTokenEstimate + 95));
  const moderateDefaultTokens =
    inputChars <= 160
      ? 220
      : Math.min(760, Math.max(240, echoTokenEstimate + 135));
  const deepMathDefaultTokens = isMathComplex
    ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(400, echoTokenEstimate + 240))
    : inputChars <= 160
      ? 240
      : Math.min(760, Math.max(240, echoTokenEstimate + 145));

  const defaultTokens = looksMultiQuestion
    ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(520, echoTokenEstimate + 240))
    : hasImage
      ? routingTier === 'deep-math'
        ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(460, echoTokenEstimate + 240))
        : routingTier === 'fast-easy' && (payload.ocrConfidence ?? 0) >= 0.65
          ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(240, echoTokenEstimate + 130))
          : Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(360, echoTokenEstimate + 180))
      : routingTier === 'fast-easy'
        ? fastEasyDefaultTokens
        : routingTier === 'deep-math'
          ? deepMathDefaultTokens
          : moderateDefaultTokens;

  const minFloorForInput = looksMultiQuestion
    ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(480, echoTokenEstimate + 220))
    : hasImage
      ? routingTier === 'deep-math'
        ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(420, echoTokenEstimate + 200))
        : routingTier === 'fast-easy' && (payload.ocrConfidence ?? 0) >= 0.65
          ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(220, echoTokenEstimate + 120))
          : Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(360, echoTokenEstimate + 180))
      : routingTier === 'fast-easy'
        ? inputChars <= 240
          ? 96
          : Math.min(520, echoTokenEstimate + 90)
        : routingTier === 'deep-math' && isMathComplex
          ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(360, echoTokenEstimate + 200))
          : inputChars <= 240
            ? 120
            : Math.min(820, echoTokenEstimate + 140);

  const targetTokens =
    payload.maxOutputTokens !== undefined
      ? Math.max(payload.maxOutputTokens, minFloorForInput)
      : defaultTokens;
  const maxTokens = Math.max(96, Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.round(targetTokens)));

  const systemPrompt =
    routingTier === 'fast-easy' && !hasImage
      ? FAST_SYSTEM_PROMPT
      : routingTier === 'deep-math'
        ? DEEP_MATH_SYSTEM_PROMPT
        : SYSTEM_PROMPT;

  let userContent: ChatCompletionRequestBody['messages'][number]['content'];
  if (hasImage && payload.imageBase64 && payload.mimeType) {
    const hintText = payload.question?.trim()
      ? `\nOCR hint: ${payload.question.trim().slice(0, 700)}`
      : '';
    const optsHint =
      payload.options && payload.options.length > 0
        ? `\nOptions hint:\n${payload.options.slice(0, 8).join('\n')}`
        : '';
    userContent = [
      {
        type: 'text',
        text: `Read and solve the practice question shown in the image as strict JSON.${hintText}${optsHint}`,
      },
      {
        type: 'image_url',
        image_url: {
          url: `data:${payload.mimeType};base64,${payload.imageBase64}`,
        },
      },
    ];
  } else {
    const optionsBlock =
      options.length > 0
        ? `\nOptions:\n${options.join('\n')}`
        : '';
    const normalizedClean = cleanQuestion.replace(/\s+/g, ' ').trim().toLowerCase();
    const normalizedRec = (payload.recognizedText ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const rawBlock =
      options.length === 0 &&
      normalizedRec &&
      normalizedRec !== normalizedClean &&
      !normalizedRec.startsWith(normalizedClean)
        ? `\nOCR:\n${payload.recognizedText!.trim().slice(0, 800)}`
        : '';
    userContent = `Question:\n${cleanQuestion}${optionsBlock}${rawBlock}`;
  }

  const body: ChatCompletionRequestBody = {
    model: selectedModel,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    max_tokens: maxTokens,
    temperature: 0,
    top_p: 1,
    stream: false,
    response_format: { type: 'json_object' },
  };

  return { body, hasImage, selectedModel, routingTier };
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          'text' in part &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('')
      .trim();
  }
  return '';
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) return fenceMatch[1].trim();
  const embeddedFenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  if (embeddedFenceMatch && embeddedFenceMatch[1]) return embeddedFenceMatch[1].trim();
  const unclosedFenceMatch = /^```(?:json)?\s*([\s\S]*)$/i.exec(trimmed);
  if (unclosedFenceMatch && unclosedFenceMatch[1]) return unclosedFenceMatch[1].trim();
  return trimmed;
}

function parseJsonStringLiteralAt(
  text: string,
  startQuoteIdx: number
): { value: string; nextIdx: number } | null {
  if (text[startQuoteIdx] !== '"') return null;
  let i = startQuoteIdx + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (i + 1 >= text.length) return null;
      if (text[i + 1] === 'u') {
        if (i + 5 >= text.length) return null;
        i += 6;
      } else {
        i += 2;
      }
      continue;
    }
    if (ch === '"') {
      try {
        const value = JSON.parse(text.slice(startQuoteIdx, i + 1)) as string;
        return { value, nextIdx: i + 1 };
      } catch {
        return null;
      }
    }
    i += 1;
  }
  return null;
}

function findMatchingCompositeEnd(text: string, startIdx: number): number | null {
  const openChar = text[startIdx];
  if (openChar !== '[' && openChar !== '{') return null;
  let depth = 0;
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const str = parseJsonStringLiteralAt(text, i);
      if (!str) return null;
      i = str.nextIdx;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return null;
}

function tryParseEmbeddedJsonObject(raw: string): Partial<AnalyzeResponsePayload> | null {
  const cleaned = stripJsonCodeFences(raw);
  const startIdx = cleaned.indexOf('{');
  if (startIdx === -1) return null;
  const endIdx = findMatchingCompositeEnd(cleaned, startIdx);
  if (endIdx === null) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(startIdx, endIdx)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Partial<AnalyzeResponsePayload>)
      : null;
  } catch {
    return null;
  }
}

export function trySalvageTruncatedJson(
  rawText: string,
  payloadQuestion?: string
): Partial<AnalyzeResponsePayload> | null {
  const cleaned = stripJsonCodeFences(rawText).trim();
  const objStart = cleaned.indexOf('{');
  if (objStart === -1) return null;

  let pos = objStart + 1;
  const out: Record<string, unknown> = {};
  const skipWs = (idx: number) => {
    let p = idx;
    while (p < cleaned.length && /\s/.test(cleaned[p])) p += 1;
    return p;
  };

  while (pos < cleaned.length) {
    pos = skipWs(pos);
    if (pos >= cleaned.length || cleaned[pos] === '}') break;
    if (cleaned[pos] === ',') {
      pos += 1;
      continue;
    }
    if (cleaned[pos] !== '"') break;

    const keyRes = parseJsonStringLiteralAt(cleaned, pos);
    if (!keyRes) break;
    pos = skipWs(keyRes.nextIdx);
    if (pos >= cleaned.length || cleaned[pos] !== ':') break;
    pos = skipWs(pos + 1);
    if (pos >= cleaned.length) break;

    const ch = cleaned[pos];
    if (ch === '"') {
      const strVal = parseJsonStringLiteralAt(cleaned, pos);
      if (!strVal) break;
      out[keyRes.value] = strVal.value;
      pos = strVal.nextIdx;
    } else if (ch === '[' || ch === '{') {
      const endIdx = findMatchingCompositeEnd(cleaned, pos);
      if (endIdx === null) break;
      try {
        out[keyRes.value] = JSON.parse(cleaned.slice(pos, endIdx));
      } catch {
        break;
      }
      pos = endIdx;
    } else {
      let endIdx = pos;
      while (endIdx < cleaned.length && !/[\s,}]/.test(cleaned[endIdx])) {
        endIdx += 1;
      }
      if (endIdx >= cleaned.length) break;
      try {
        out[keyRes.value] = JSON.parse(cleaned.slice(pos, endIdx));
      } catch {
        break;
      }
      pos = endIdx;
    }
  }

  const salvaged = out as Partial<AnalyzeResponsePayload>;
  if (salvaged.hasQuestion === false) {
    return typeof salvaged.explanation === 'string' || typeof salvaged.answer === 'string'
      ? salvaged
      : null;
  }

  const hasQuestionText =
    (typeof salvaged.question === 'string' && salvaged.question.trim().length > 0) ||
    Boolean(payloadQuestion?.trim());
  const hasCompleteCore =
    hasQuestionText &&
    typeof salvaged.correctOption === 'string' &&
    salvaged.correctOption.trim().length > 0 &&
    typeof salvaged.answer === 'string' &&
    salvaged.answer.trim().length > 0;

  return hasCompleteCore ? salvaged : null;
}

function normalizeAmbiguity(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, 400);
  if (!trimmed || /^(none|n\/a|na|null|false|no|clear)$/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function ensureOptionPrefixesWhenUnlabeled(
  options: string[],
  rawCorrectOption: unknown
): string[] {
  if (options.length < 2 || options.length > 6) return options;
  const hasAnyExplicitLabel = options.some(
    (opt) => parseOptionLabelAndBody(opt, false).code !== null
  );
  if (hasAnyExplicitLabel) return options;

  const looksLikeSpaceLabeled =
    options.every((opt) => /^[A-F]\s+\S/.test(opt.trim())) &&
    options[0]?.trim().startsWith('A ') &&
    options[1]?.trim().startsWith('B ');
  if (looksLikeSpaceLabeled) return options;

  const codeStr = typeof rawCorrectOption === 'string' ? rawCorrectOption.trim() : '';
  const useNumbers = /^[1-6]$/.test(codeStr);
  return options.map((opt, idx) =>
    useNumbers ? `${idx + 1}. ${opt.trim()}` : `${String.fromCharCode(65 + idx)}. ${opt.trim()}`
  );
}

function extractEmbeddedOptionCode(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const directMatch =
    /^(?:the\s+)?(?:correct\s+)?(?:answer|option|choice)\s*(?:is|:|-)?\s*[([]?([A-F]|[1-6])(?:[).:\]]|\s|$)/i.exec(
      trimmed
    );
  if (directMatch?.[1]) return directMatch[1].toUpperCase();
  const inlineMatch =
    /\b(?:answer|option|choice)\s+(?:is\s+)?[([]?([A-F]|[1-6])[).:\]]?(?=\s|[.,;!?]|$)/i.exec(
      trimmed
    );
  if (inlineMatch?.[1]) return inlineMatch[1].toUpperCase();
  return null;
}

function normalizeOptionCode(rawCode: unknown, options: string[], answer: string): string {
  const trimmed = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!trimmed || /^(?:N\/A|NONE|NULL)$/i.test(trimmed)) {
    const cleanAns = answer.trim().toLowerCase();
    if (cleanAns && options.length > 0) {
      for (let i = 0; i < options.length && i < 6; i++) {
        const info = parseOptionLabelAndBody(options[i]);
        const optLower = options[i].trim().toLowerCase();
        const optBody = info.body.trim().toLowerCase();
        if (optLower === cleanAns || (optBody && optBody === cleanAns)) {
          return info.code ?? String.fromCharCode(65 + i);
        }
      }
      const embedded = extractEmbeddedOptionCode(answer);
      if (embedded) {
        const hasLabel = options.some((opt, idx) => {
          const code = parseOptionLabelAndBody(opt).code ?? (idx < 6 ? String.fromCharCode(65 + idx) : '');
          return code === embedded;
        });
        if (hasLabel) return embedded;
      }
      const ansWords = cleanAns.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
      if (ansWords.length > 0) {
        let bestCode: string | null = null;
        let bestScore = 0;
        for (let i = 0; i < options.length && i < 6; i++) {
          const info = parseOptionLabelAndBody(options[i]);
          const bodyLower = info.body.trim().toLowerCase();
          if (bodyLower && (cleanAns.includes(bodyLower) || bodyLower.includes(cleanAns))) {
            return info.code ?? String.fromCharCode(65 + i);
          }
          const optWords = new Set(bodyLower.split(/[^a-z0-9]+/).filter((w) => w.length >= 2));
          if (optWords.size > 0) {
            const shared = ansWords.filter((w) => optWords.has(w)).length;
            const score = shared / Math.max(ansWords.length, optWords.size);
            if (score > bestScore) {
              bestScore = score;
              bestCode = info.code ?? String.fromCharCode(65 + i);
            }
          }
        }
        if (bestCode && bestScore >= 0.4) return bestCode;
      }
    }
    return 'N/A';
  }
  if (/^\d+\s*:/.test(trimmed)) return trimmed.slice(0, 40);
  const singleLetterMatch = /^(?:option\s*)?[([]?([A-F])(?:[).:\]]\s*|\s|$)/i.exec(trimmed);
  if (singleLetterMatch) return singleLetterMatch[1].toUpperCase();
  const singleNumMatch = /^(?:option\s*)?[([]?([1-6])(?:[).:\]]\s*|\s|$)/i.exec(trimmed);
  if (singleNumMatch) return singleNumMatch[1];
  const embeddedFromCode = extractEmbeddedOptionCode(trimmed);
  if (embeddedFromCode) return embeddedFromCode;
  return trimmed.slice(0, 40);
}

function alignOptionCodeWithAnswer(
  code: string,
  options: string[],
  rawAnswer: string
): { correctOption: string; answer: string } {
  const cleanAns = rawAnswer.trim();
  if (options.length === 0 || !cleanAns) {
    return { correctOption: code, answer: cleanAns };
  }

  const ansInfo = parseOptionLabelAndBody(cleanAns);
  const parsedOpts = options.map((o, idx) => {
    const info = parseOptionLabelAndBody(o);
    return {
      code: info.code ?? (idx < 6 ? String.fromCharCode(65 + idx) : ''),
      bodyNorm: info.body.replace(/\s+/g, ' ').trim().toLowerCase(),
      rawBody: info.body || o.trim(),
    };
  });

  const embeddedAns = extractEmbeddedOptionCode(cleanAns);
  if (
    embeddedAns &&
    /^(?:the\s+)?(?:correct\s+)?(?:answer|option|choice)\s*(?:is|:|-)?\s*[([]?[A-F1-6][).:\]]?\.?$/i.test(
      cleanAns
    )
  ) {
    const matchedEmbedded = parsedOpts.find((o) => o.code === embeddedAns);
    if (matchedEmbedded) {
      return {
        correctOption: matchedEmbedded.code,
        answer: matchedEmbedded.rawBody,
      };
    }
  }

  if (ansInfo.code && !ansInfo.body) {
    const targetCode = code !== 'N/A' ? code : ansInfo.code;
    if (ansInfo.code === targetCode) {
      const matchedByLabel = parsedOpts.find((o) => o.code === ansInfo.code);
      if (matchedByLabel) {
        return {
          correctOption: matchedByLabel.code,
          answer: matchedByLabel.rawBody,
        };
      }
    }
  }

  const ansBodyNorm = (ansInfo.body || cleanAns).replace(/\s+/g, ' ').trim().toLowerCase();
  const currentOpt = parsedOpts.find((o) => o.code === code);
  const currentMatchesAns = Boolean(
    currentOpt && ansBodyNorm && currentOpt.bodyNorm === ansBodyNorm
  );
  const exactMatches = parsedOpts.filter(
    (o) => Boolean(o.bodyNorm && ansBodyNorm && o.bodyNorm === ansBodyNorm)
  );

  if (!currentMatchesAns && exactMatches.length === 1 && exactMatches[0].code) {
    return {
      correctOption: exactMatches[0].code,
      answer: ansInfo.code ? exactMatches[0].rawBody : cleanAns,
    };
  }

  return { correctOption: code, answer: cleanAns };
}

export function parseNaraRouterAnalyzeResponse(
  completion: ChatCompletionResponseShape,
  payload: AnalyzeRequestPayload,
  hasImage: boolean,
  options: { allowTruncatedSalvage?: boolean } = {}
): AnalyzeResponsePayload {
  const choice = completion?.choices?.[0];
  const finishReason = choice?.finish_reason ?? null;
  const rawContent = extractMessageText(choice?.message?.content);

  if (!rawContent) {
    if (completion?.error?.message) {
      throw new NaraRouterServiceError(
        `NaraRouter API error: ${sanitizeUpstreamMessage(completion.error.message).slice(0, 180)}`,
        502,
        'AI_UPSTREAM_ERROR'
      );
    }
    if (finishReason === 'length') {
      throw new NaraRouterServiceError(
        'Model output was truncated before returning an answer. Increase Output Token Budget in Settings and retry.',
        502,
        'TRUNCATED_RESPONSE'
      );
    }
    if (choice?.message?.refusal) {
      throw new NaraRouterServiceError(
        'Model declined to process this request.',
        422,
        'MODEL_REFUSAL'
      );
    }
    throw new NaraRouterServiceError(
      'NaraRouter returned an empty response.',
      502,
      'EMPTY_RESPONSE'
    );
  }

  const cleanedJsonText = stripJsonCodeFences(rawContent);
  let parsed: Partial<AnalyzeResponsePayload>;
  let salvagedFromTruncation = false;
  try {
    parsed = JSON.parse(cleanedJsonText) as Partial<AnalyzeResponsePayload>;
  } catch {
    const embedded = tryParseEmbeddedJsonObject(rawContent);
    if (embedded) {
      parsed = embedded;
    } else if (finishReason === 'length' && options.allowTruncatedSalvage) {
      const salvaged = trySalvageTruncatedJson(cleanedJsonText, payload.question);
      if (salvaged) {
        parsed = salvaged;
        salvagedFromTruncation = true;
      } else {
        throw new NaraRouterServiceError(
          'Model response was truncated before completing valid JSON.',
          502,
          'TRUNCATED_RESPONSE'
        );
      }
    } else if (finishReason === 'length') {
      throw new NaraRouterServiceError(
        'Model response was truncated before completing valid JSON.',
        502,
        'TRUNCATED_RESPONSE'
      );
    } else {
      throw new NaraRouterServiceError(
        'NaraRouter returned malformed JSON output.',
        502,
        'INVALID_JSON'
      );
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NaraRouterServiceError(
      'NaraRouter returned an unexpected JSON structure.',
      502,
      'INVALID_RESPONSE_SCHEMA'
    );
  }

  let confidence =
    typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
      ? parsed.confidence
      : 0.5;
  if (confidence > 1 && confidence <= 100) confidence = confidence / 100;
  confidence = Math.max(0, Math.min(1, confidence));

  let isIncomplete = Boolean(parsed.isIncomplete) || salvagedFromTruncation;
  const rawAmbiguity = normalizeAmbiguity(parsed.ambiguity);
  let ambiguity = [
    rawAmbiguity,
    salvagedFromTruncation
      ? 'Response reached token limit near completion; verify full explanation.'
      : isIncomplete && !rawAmbiguity
        ? 'Question text was partially blurred or incomplete; answer is a calculated possibility.'
        : '',
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 400);

  const rawItems: SolvedQuestionItemPayload[] = [];
  const itemVerificationWarnings: string[] = [];
  if (Array.isArray(parsed.items)) {
    for (let itemIdx = 0; itemIdx < parsed.items.length; itemIdx++) {
      const candidate = parsed.items[itemIdx];
      if (!candidate || typeof candidate !== 'object') continue;
      const it = candidate as Partial<SolvedQuestionItemPayload>;
      const q = typeof it.question === 'string' ? it.question.trim() : '';
      const ans = typeof it.answer === 'string' ? it.answer.trim() : '';
      const exp = typeof it.explanation === 'string' ? it.explanation.trim() : '';
      const rawItemOpts = Array.isArray(it.options)
        ? it.options
            .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
            .map((o) => o.trim())
        : [];
      const prefix = `[Q${itemIdx + 1}] `;
      const srcItemOpts = (payload.options ?? [])
        .filter((o) => o.startsWith(prefix))
        .map((o) => o.slice(prefix.length).trim());
      const rawItemCode = normalizeOptionCode(it.correctOption, rawItemOpts, ans);
      const rawItemMatchedBody =
        rawItemOpts.length >= 2 && rawItemCode !== 'N/A'
          ? (() => {
              const found = rawItemOpts.find((o, idx) => {
                const info = parseOptionLabelAndBody(o);
                return (info.code ?? (idx < 6 ? String.fromCharCode(65 + idx) : '')) === rawItemCode;
              });
              return found ? parseOptionLabelAndBody(found).body || found : '';
            })()
          : '';
      const reconciledOpts = ensureOptionPrefixesWhenUnlabeled(
        reconcileSourceOptions(srcItemOpts, rawItemOpts, { hasImage }).options,
        it.correctOption
      );
      const ansForAlign = ans || rawItemMatchedBody;
      const rawOpt = normalizeOptionCode(it.correctOption, reconciledOpts, ansForAlign);
      const alignedItem = alignOptionCodeWithAnswer(rawOpt, reconciledOpts, ansForAlign);
      if (!q || !alignedItem.answer) continue;

      const verifiedItem = verifyPracticeAnalysis({
        question: q,
        options: reconciledOpts,
        correctOption: alignedItem.correctOption,
        answer: alignedItem.answer,
        explanation: exp,
        confidence,
        ambiguity: '',
        isIncomplete,
        hasImage,
        ocrConfidence: payload.ocrConfidence,
      });

      if (verifiedItem.isIncomplete) isIncomplete = true;
      if (verifiedItem.ambiguity) {
        itemVerificationWarnings.push(`Q${itemIdx + 1}: ${verifiedItem.ambiguity}`);
      }
      confidence = Math.min(confidence, verifiedItem.confidence);

      rawItems.push({
        question: q,
        options: verifiedItem.options,
        correctOption: verifiedItem.correctOption,
        answer: verifiedItem.answer,
        explanation:
          verifiedItem.isIncomplete || verifiedItem.ambiguity.length > 0
            ? verifiedItem.explanation
            : '',
      });
    }
  }

  const hasQuestion =
    parsed.hasQuestion !== false &&
    Boolean(
      (typeof parsed.question === 'string' && parsed.question.trim().length > 0) ||
        rawItems.length > 0 ||
        (!hasImage && payload.question?.trim())
    );

  const realUsage = extractRealUsage(completion);

  if (!hasQuestion) {
    return {
      hasQuestion: false,
      question: '',
      options: [],
      correctOption: 'N/A',
      answer:
        typeof parsed.answer === 'string' && parsed.answer.trim()
          ? parsed.answer.trim()
          : 'Your question is not visible. Please move to the next question.',
      explanation:
        typeof parsed.explanation === 'string' && parsed.explanation.trim()
          ? parsed.explanation.trim()
          : '',
      confidence: 0,
      ambiguity:
        normalizeAmbiguity(parsed.ambiguity) ||
        'Question text is not visible or is completely unreadable.',
      isIncomplete: false,
      usage: realUsage,
    };
  }

  if (itemVerificationWarnings.length > 0) {
    ambiguity = [ambiguity, ...itemVerificationWarnings].filter(Boolean).join(' ').slice(0, 480);
  }
  if (isIncomplete || ambiguity.length > 0) {
    confidence = Math.min(confidence, 0.55);
  }

  const multiItems = rawItems.length >= 2 ? rawItems.slice(0, 3) : undefined;
  const singleFallbackItem = rawItems.length === 1 ? rawItems[0] : undefined;

  let correctOption =
    typeof parsed.correctOption === 'string' && parsed.correctOption.trim()
      ? parsed.correctOption.trim().slice(0, 40)
      : singleFallbackItem?.correctOption ?? 'N/A';

  let answer =
    typeof parsed.answer === 'string' && parsed.answer.trim()
      ? parsed.answer.trim()
      : singleFallbackItem?.answer ?? '';

  let explanation =
    typeof parsed.explanation === 'string' && parsed.explanation.trim()
      ? parsed.explanation.trim()
      : singleFallbackItem?.explanation ?? '';

  let finalQuestion =
    typeof parsed.question === 'string' && parsed.question.trim()
      ? parsed.question.trim()
      : singleFallbackItem?.question ?? (payload.question ?? '').trim();

  const fallbackOptions = payload.options ?? [];
  let cleanedOptions = Array.isArray(parsed.options)
    ? parsed.options
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : singleFallbackItem?.options ?? fallbackOptions;

  if (multiItems) {
    if (!finalQuestion) {
      finalQuestion = multiItems.map((it, idx) => `Q${idx + 1}. ${it.question}`).join('\n\n');
    }
    if (!answer) {
      answer = multiItems.map((it, idx) => `Q${idx + 1}: ${it.answer}`).join('  |  ');
    }
    if (!explanation && multiItems.some((it) => Boolean(it.explanation))) {
      explanation = multiItems
        .map((it, idx) => (it.explanation ? `Question ${idx + 1}: ${it.explanation}` : ''))
        .filter(Boolean)
        .join('\n\n');
    }
    if (correctOption === 'N/A') {
      const codes = multiItems
        .map((it, idx) =>
          it.correctOption && it.correctOption !== 'N/A' ? `${idx + 1}: ${it.correctOption}` : ''
        )
        .filter(Boolean);
      if (codes.length > 0) correctOption = codes.join(' | ').slice(0, 40);
    }
    if (
      cleanedOptions.length === 0 ||
      !cleanedOptions.some((opt) => /^\[Q\d+\]/i.test(opt))
    ) {
      const groupedFromItems = multiItems.flatMap((it, idx) =>
        it.options.map((opt) => `[Q${idx + 1}] ${opt}`)
      );
      if (groupedFromItems.length > 0) cleanedOptions = groupedFromItems;
    }
  }

  // Capture the option body pointed to by the AI's raw correctOption BEFORE reconciling option order,
  // so if reconciliation restores canonical source order we remap the letter instead of flipping the answer.
  const preReconcileCode = !multiItems
    ? normalizeOptionCode(correctOption, cleanedOptions, answer)
    : 'N/A';
  const preReconcileOptionBody =
    !multiItems && cleanedOptions.length >= 2 && preReconcileCode !== 'N/A'
      ? (() => {
          const found = cleanedOptions.find((o, idx) => {
            const info = parseOptionLabelAndBody(o);
            return (info.code ?? (idx < 6 ? String.fromCharCode(65 + idx) : '')) === preReconcileCode;
          });
          return found ? parseOptionLabelAndBody(found).body || found : '';
        })()
      : '';

  const reconciledSingle = !multiItems
    ? reconcileSourceOptions(fallbackOptions, cleanedOptions, { hasImage })
    : {
        options: sortOptionsChronologically(
          cleanedOptions.length > 0 ? cleanedOptions : fallbackOptions
        ),
      };
  let finalOptions = !multiItems
    ? ensureOptionPrefixesWhenUnlabeled(reconciledSingle.options, correctOption)
    : reconciledSingle.options;
  const sortedFallback = sortOptionsChronologically(fallbackOptions);
  if (
    !multiItems &&
    sortedFallback.length >= 2 &&
    finalOptions.length === sortedFallback.length
  ) {
    finalOptions = sortOptionsChronologically(
      finalOptions.map((opt, idx) => {
        if (/^[([]?(?:[A-Fa-f]|[1-6])[).:\]]\s+/.test(opt)) return opt;
        const fbPrefix = /^([(]?(?:[A-Fa-f]|[1-6])[).:\]]\s+)/.exec(sortedFallback[idx].trim());
        return fbPrefix ? `${fbPrefix[1]}${opt}` : opt;
      })
    );
  }

  let verificationSummary: VerificationSummary | undefined;
  if (!multiItems) {
    const answerIsBareLabel = Boolean(
      answer &&
        parseOptionLabelAndBody(answer).code &&
        !parseOptionLabelAndBody(answer).body
    );
    const answerForAlign =
      preReconcileOptionBody && (!answer.trim() || answerIsBareLabel)
        ? preReconcileOptionBody
        : answer;
    const normalizedCode = normalizeOptionCode(correctOption, finalOptions, answerForAlign);
    const aligned = alignOptionCodeWithAnswer(normalizedCode, finalOptions, answerForAlign);
    const verified = verifyPracticeAnalysis({
      question: finalQuestion,
      options: finalOptions,
      correctOption: aligned.correctOption,
      answer: aligned.answer,
      explanation,
      confidence,
      ambiguity,
      isIncomplete,
      hasImage,
      ocrConfidence: payload.ocrConfidence,
    });
    finalOptions = verified.options;
    correctOption = verified.correctOption;
    answer = verified.answer;
    explanation = verified.explanation;
    confidence = verified.confidence;
    ambiguity = verified.ambiguity;
    isIncomplete = verified.isIncomplete;
    verificationSummary = verified.verification;
  } else {
    verificationSummary = {
      complexity: classifyQuestionComplexity(finalQuestion, finalOptions),
      checksPerformed: [
        'Multi-question item decomposition & option alignment check',
        'Per-item independent deterministic verification',
      ],
      verified: !isIncomplete && !ambiguity && confidence >= 0.7,
      abstained: multiItems.every((it) => it.correctOption === 'N/A'),
      inputClassification: isIncomplete ? 'missing-information' : 'clearly-recognized',
    };
  }

  if (!answer && correctOption && correctOption !== 'N/A' && finalOptions.length > 0) {
    const matchedOpt = finalOptions.find(
      (opt) => parseOptionLabelAndBody(opt).code === correctOption
    );
    if (matchedOpt) answer = parseOptionLabelAndBody(matchedOpt).body || matchedOpt;
  }

  if (!answer) {
    throw new NaraRouterServiceError(
      'NaraRouter response did not include required answer fields.',
      502,
      'INVALID_RESPONSE_SCHEMA'
    );
  }

  const finalExplanation = isIncomplete || ambiguity.length > 0 ? explanation : '';

  return {
    hasQuestion: true,
    question: finalQuestion,
    options: finalOptions,
    correctOption,
    answer,
    explanation: finalExplanation,
    confidence: Number(confidence.toFixed(2)),
    ambiguity,
    isIncomplete,
    verification: verificationSummary,
    usage: realUsage,
    ...(multiItems ? { items: multiItems } : {}),
  };
}

/**
 * Strictly distinguishes TOKEN / CREDIT quota exhaustion (triggers key rotation)
 * from RPM rate limits (429 RPM — MUST NOT rotate keys).
 */
export function isTokenQuotaExhaustion(
  status: number,
  rawMessage: string,
  errorCode?: string | number
): boolean {
  if (status === 402) return true;
  const text = `${String(errorCode ?? '')} ${rawMessage}`.toLowerCase();

  // Explicit RPM / per-minute / per-second / concurrency limits are NOT token exhaustion
  const isRpmOnly =
    /\b(rpm|requests?\s+per\s+minute|requests?\s+per\s+second|rate\s+limit\s+per\s+minute|too\s+many\s+requests\s+per)\b/.test(
      text
    ) && !/\b(token|credit|quota|balance|insufficient_quota)\b/.test(text);
  if (isRpmOnly) return false;

  if (status === 429 || status === 403) {
    return (
      /\binsufficient[_\s-]quota\b/.test(text) ||
      /\binsufficient[_\s-]balance\b/.test(text) ||
      /\btoken[s]?\s*(?:quota|limit)?\s*(?:exceeded|exhausted|over|depleted|used\s+up)\b/.test(text) ||
      /\bout\s+of\s+(?:tokens?|credits?|quota)\b/.test(text) ||
      /\bdaily\s+(?:token|free)?\s*quota\b/.test(text) ||
      /\bquota\s+(?:exceeded|exhausted|reached|depleted)\b/.test(text) ||
      /\bcredit[s]?\s*(?:exhausted|depleted|insufficient|exceeded)\b/.test(text) ||
      /\bbilling\s*(?:hard\s*limit|required|exhausted)\b/.test(text)
    );
  }
  return false;
}

export function isUnsupportedImageError(rawMessage: string): boolean {
  return /\b(image|vision|multimodal|image_url|media\s+type|unsupported\s+content)\b/i.test(
    rawMessage
  ) && /\b(unsupported|not\s+support|invalid|cannot\s+process|does\s+not\s+accept)\b/i.test(rawMessage);
}

export function mapNaraRouterHttpError(
  status: number,
  rawBodyText: string,
  modelName: string,
  headers?: Headers | Record<string, string | undefined> | null,
  hasImage = false,
  meta?: { apiKeyId?: string; apiKeyLabel?: string }
): NaraRouterServiceError {
  const retryAfterSec = extractRetryAfterSec(headers);
  let extractedMsg = rawBodyText;
  let extractedCode: string | number | undefined;
  try {
    const parsed = JSON.parse(rawBodyText) as {
      error?: { message?: string; code?: string | number; type?: string } | string;
      message?: string;
      detail?: string;
    };
    if (typeof parsed.error === 'string') {
      extractedMsg = parsed.error;
    } else if (parsed.error && typeof parsed.error === 'object') {
      if (typeof parsed.error.message === 'string') extractedMsg = parsed.error.message;
      if (parsed.error.code !== undefined) extractedCode = parsed.error.code;
      else if (parsed.error.type) extractedCode = parsed.error.type;
    } else if (typeof parsed.detail === 'string') {
      extractedMsg = parsed.detail;
    } else if (typeof parsed.message === 'string') {
      extractedMsg = parsed.message;
    }
  } catch {
    // Keep raw text when not JSON
  }

  const safeMessage = sanitizeUpstreamMessage(extractedMsg || `HTTP ${status}`);
  const errMeta = {
    upstreamStatus: status,
    apiKeyId: meta?.apiKeyId,
    apiKeyLabel: meta?.apiKeyLabel,
    modelUsed: modelName,
  };

  // Token/credit quota exhaustion — distinct from RPM rate limiting
  if (isTokenQuotaExhaustion(status, safeMessage, extractedCode)) {
    return new NaraRouterServiceError(
      'Token quota exhausted on current NaraRouter API key.',
      429,
      'QUOTA_EXCEEDED',
      retryAfterSec ?? 30,
      errMeta
    );
  }

  if (status === 400) {
    if (hasImage && isUnsupportedImageError(safeMessage)) {
      return new NaraRouterServiceError(
        `Model (${modelName}) does not support this image input. Switching to fallback or use Review / Edit.`,
        400,
        'UNSUPPORTED_IMAGE',
        undefined,
        errMeta
      );
    }
    return new NaraRouterServiceError(
      `Invalid request sent to NaraRouter: ${safeMessage.slice(0, 180)}`,
      400,
      'BAD_REQUEST',
      undefined,
      errMeta
    );
  }

  if (status === 401) {
    return new NaraRouterServiceError(
      'NaraRouter API authentication failed. Verify NARAROUTER_API_KEY_1..4 on the server.',
      401,
      'UNAUTHORIZED',
      undefined,
      errMeta
    );
  }

  if (status === 403) {
    return new NaraRouterServiceError(
      `NaraRouter API permission denied: ${safeMessage.slice(0, 160)}`,
      403,
      'PERMISSION_DENIED',
      undefined,
      errMeta
    );
  }

  if (status === 404) {
    return new NaraRouterServiceError(
      `Requested NaraRouter model (${modelName}) is unavailable or not found.`,
      502,
      'MODEL_UNAVAILABLE',
      undefined,
      errMeta
    );
  }

  if (status === 429) {
    const waitNote = retryAfterSec ? ` Wait ~${retryAfterSec}s before retrying.` : ' Wait briefly before retrying.';
    return new NaraRouterServiceError(
      `NaraRouter rate limit reached (HTTP 429).${waitNote}`,
      429,
      'RATE_LIMITED',
      retryAfterSec ?? 10,
      errMeta
    );
  }

  if (status === 503) {
    return new NaraRouterServiceError(
      `NaraRouter upstream provider is temporarily unavailable (HTTP 503).`,
      503,
      'PROVIDER_UNAVAILABLE',
      retryAfterSec ?? 10,
      errMeta
    );
  }

  if (status === 422 && hasImage && isUnsupportedImageError(safeMessage)) {
    return new NaraRouterServiceError(
      `Unsupported image input for model (${modelName}).`,
      400,
      'UNSUPPORTED_IMAGE',
      undefined,
      errMeta
    );
  }

  if (status === 504) {
    return new NaraRouterServiceError(
      'NaraRouter upstream request timed out (HTTP 504).',
      504,
      'TIMEOUT',
      undefined,
      { ...errMeta, timeoutLocation: 'nararouter_upstream_gateway' }
    );
  }

  if (status >= 500) {
    return new NaraRouterServiceError(
      'NaraRouter is experiencing a temporary server error. Please retry shortly.',
      502,
      'AI_UPSTREAM_ERROR',
      retryAfterSec,
      errMeta
    );
  }

  return new NaraRouterServiceError(
    `NaraRouter API returned an unexpected error (HTTP ${status}).`,
    502,
    'AI_UPSTREAM_ERROR',
    retryAfterSec,
    errMeta
  );
}

export interface ExecuteNaraRouterOptions {
  fetchImpl?: typeof fetch;
  config?: NaraRouterRuntimeConfig;
  keyPool?: NaraRouterKeyPool;
  limiter?: NaraRouterRateLimiter;
  maxAttempts?: number;
  baseBackoffMs?: number;
  overallBudgetMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  jitterRandom?: () => number;
  signal?: AbortSignal;
  suppressFailureLog?: boolean;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function formatErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown';
  const cause = (err as Error & { cause?: unknown }).cause;
  let causePart = '';
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: string }).code;
    causePart = ` (${[code, cause.message].filter(Boolean).join(': ')})`;
  }
  return sanitizeSecretMessage(`${err.message}${causePart}`).slice(0, 200);
}

export async function analyzePracticeQuestion(
  payload: AnalyzeRequestPayload,
  options: ExecuteNaraRouterOptions = {}
): Promise<AnalyzeResponsePayload> {
  const hasImage = Boolean(payload.imageBase64 && payload.mimeType);

  // 1. Deterministic fast-path for crisp math/logic (0 upstream calls, 0 tokens)
  const fastSolved = trySolveDeterministicFastPath({
    question: payload.question,
    options: payload.options,
    recognizedText: payload.recognizedText,
    ocrConfidence: payload.ocrConfidence,
    hasImage,
  });
  if (fastSolved) {
    return {
      hasQuestion: true,
      question: fastSolved.question,
      options: fastSolved.options,
      correctOption: fastSolved.correctOption,
      answer: fastSolved.answer,
      explanation: fastSolved.explanation,
      confidence: fastSolved.confidence,
      ambiguity: fastSolved.ambiguity,
      isIncomplete: fastSolved.isIncomplete,
      verification: fastSolved.verification,
      provider: 'local-fast-path',
      routingTier: 'instant-local',
      apiKeyLabel: 'local',
      modelUsed: 'deterministic-verifier',
      usage: null,
    };
  }

  const callerSignal = options.signal;
  if (callerSignal?.aborted) {
    throw new NaraRouterServiceError('Request cancelled by client.', 499, 'CLIENT_CANCELLED');
  }

  const config = options.config ?? getNaraRouterConfig();
  const keyPool = options.keyPool ?? globalNaraRouterKeyPool;
  const limiter = options.limiter ?? globalNaraRouterLimiter;
  const fetchFn = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl
    ? (ms: number) => options.sleepImpl!(ms)
    : (ms: number) => defaultSleep(ms, callerSignal);
  const rand = options.jitterRandom ?? Math.random;

  if (keyPool.getConfiguredCount() === 0) {
    throw new NaraRouterServiceError(
      'NaraRouter API credentials are not configured on the server. Add NARAROUTER_API_KEY_1..4 in server environment variables.',
      503,
      'API_KEY_MISSING'
    );
  }

  if (keyPool.areAllConfiguredKeysExhausted()) {
    const err = new NaraRouterServiceError(
      'All configured NaraRouter API keys have exhausted their token quota. AI tokens over.',
      429,
      'QUOTA_EXCEEDED',
      60
    );
    throw err;
  }

  if (!keyPool.hasAvailableKey()) {
    throw new NaraRouterServiceError(
      'No valid NaraRouter API credential is available (authentication failed on configured keys).',
      401,
      'UNAUTHORIZED'
    );
  }

  const looksMultiQuestion =
    /\bQ2[.:]/i.test(payload.question ?? '') ||
    (payload.options ?? []).some((opt) => /^\[Q2\]/i.test(opt));
  const cleanQuestion = payload.question?.trim() || payload.recognizedText?.trim() || '';
  const routingTier = classifyAiRoutingTier({
    question: cleanQuestion,
    options: payload.options ?? [],
    hasImage,
    looksMultiQuestion,
  });
  const tierTimeoutMs =
    routingTier === 'fast-easy' && !hasImage
      ? Math.min(config.timeoutMs, 14000)
      : config.timeoutMs;

  const requestStart = Date.now();
  const totalBudgetMs =
    options.overallBudgetMs ??
    Math.max(
      tierTimeoutMs + 20,
      Math.min(getBackendTotalBudgetMs(), Math.round(tierTimeoutMs * 1.65))
    );
  const deadlineMs = requestStart + totalBudgetMs;
  const minAttemptFloorMs = Math.min(1000, Math.max(20, Math.floor(tierTimeoutMs * 0.2)));
  const endpoint = `${config.baseUrl}/chat/completions`;
  const standardModel = hasImage ? config.visionModel || config.model : config.model;
  const primaryModel = selectModelForRoutingTier(routingTier, hasImage, config);

  const modelQueue = Array.from(
    new Set(
      [primaryModel, standardModel, config.fallbackModel].filter(
        (m): m is string => Boolean(m && m.trim())
      )
    )
  );
  let lastError: NaraRouterServiceError | undefined;
  let rotatedCount = 0;
  const maxRotations = Math.max(0, keyPool.getConfiguredCount() - 1);
  const maxNetworkRetriesPerModel = Math.max(1, Math.min(2, options.maxAttempts ?? 2));
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 350);

  modelLoop: for (let mIdx = 0; mIdx < modelQueue.length; mIdx++) {
    const activeModel = modelQueue[mIdx];
    const isFallbackModel = mIdx > 0;
    const payloadState = buildNaraRouterChatPayload(payload, config, activeModel);
    const currentBody = payloadState.body;
    const serializedBody = JSON.stringify(currentBody);
    let networkAttempts = 0;

    while (true) {
      if (callerSignal?.aborted) {
        throw new NaraRouterServiceError('Request cancelled by client.', 499, 'CLIENT_CANCELLED');
      }

      const activeKey = keyPool.getActiveCredential();
      if (!activeKey) {
        const allExhausted = keyPool.areAllConfiguredKeysExhausted();
        const noKeyErr = allExhausted
          ? new NaraRouterServiceError(
              'All configured NaraRouter API keys have exhausted their token quota. AI tokens over.',
              429,
              'QUOTA_EXCEEDED',
              60
            )
          : new NaraRouterServiceError(
              'No valid NaraRouter API credential is available.',
              401,
              'UNAUTHORIZED'
            );
        keyPool.recordError({
          code: noKeyErr.code,
          status: noKeyErr.status,
          message: noKeyErr.message,
          model: activeModel,
        });
        throw noKeyErr;
      }

      const remainingBudgetMs = deadlineMs - Date.now();
      if (remainingBudgetMs <= Math.min(80, minAttemptFloorMs) && lastError) {
        throw lastError;
      }

      // Strictly enforce global 30 RPM rolling 60s window across all tabs/users/rotations/fallbacks
      try {
        await limiter.acquire({
          signal: callerSignal,
          maxWaitMs: Math.min(remainingBudgetMs > 500 ? remainingBudgetMs - 300 : 0, 12_000),
        });
      } catch (limitErr: unknown) {
        if (limitErr instanceof RateLimitExceededError) {
          const rpmErr = new NaraRouterServiceError(
            limitErr.message,
            429,
            'RATE_LIMITED',
            limitErr.retryAfterSec,
            { apiKeyId: activeKey.id, apiKeyLabel: activeKey.shortLabel, modelUsed: activeModel }
          );
          keyPool.recordError({
            code: 'RATE_LIMITED',
            status: 429,
            message: rpmErr.message,
            apiKeyId: activeKey.id,
            model: activeModel,
          });
          throw rpmErr;
        }
        throw new NaraRouterServiceError('Request cancelled by client.', 499, 'CLIENT_CANCELLED');
      }

      const attemptBudgetMs = deadlineMs - Date.now();
      const attemptTimeoutMs = Math.max(1, Math.min(tierTimeoutMs, attemptBudgetMs));
      const controller = new AbortController();
      let timedOutLocally = false;
      const onCallerAbort = () => controller.abort();
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      const timer = setTimeout(() => {
        timedOutLocally = true;
        controller.abort();
      }, attemptTimeoutMs);

      keyPool.recordAttemptStart(activeKey.id);
      const attemptStart = Date.now();

      try {
        const response = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${activeKey.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': 'practice-study-scanner',
          },
          body: serializedBody,
          signal: controller.signal,
        });

        const rawText = await response.text();
        const quotaHeaders = extractProviderQuotaHeaders(response.headers);
        const attemptDurationMs = Date.now() - attemptStart;

        if (!response.ok) {
          const mapped = mapNaraRouterHttpError(
            response.status,
            rawText,
            activeModel,
            response.headers,
            hasImage,
            { apiKeyId: activeKey.id, apiKeyLabel: activeKey.shortLabel }
          );

          keyPool.recordError({
            code: mapped.code,
            status: response.status,
            message: mapped.message,
            apiKeyId: activeKey.id,
            model: activeModel,
          });

          if (!isRunningUnderUnitTest(Boolean(options.fetchImpl)) && !options.suppressFailureLog) {
            console.warn('[naraRouterService] upstream_http_error', {
              key: activeKey.id,
              model: activeModel,
              isFallbackModel,
              hasImage,
              status: response.status,
              durationMs: attemptDurationMs,
              code: mapped.code,
              detail: sanitizeUpstreamMessage(rawText).slice(0, 180) || mapped.message,
            });
          }

          // 1. TOKEN QUOTA EXHAUSTED -> Rotate smoothly to the next configured key ONLY!
          if (mapped.code === 'QUOTA_EXCEEDED') {
            const nextKey = keyPool.markQuotaExhaustedAndRotate(activeKey.id, mapped.message);
            if (nextKey && rotatedCount < maxRotations) {
              rotatedCount += 1;
              if (!isRunningUnderUnitTest(Boolean(options.fetchImpl))) {
                console.info('[naraRouterService] rotating_key_on_token_exhaustion', {
                  fromKey: activeKey.id,
                  toKey: nextKey.id,
                  rotation: rotatedCount,
                });
              }
              lastError = mapped;
              continue; // retry immediately with next key under the same model
            }
            // All keys exhausted
            throw new NaraRouterServiceError(
              'All NaraRouter API keys have exhausted their token quota. AI tokens over.',
              429,
              'QUOTA_EXCEEDED',
              mapped.retryAfterSec ?? 60,
              {
                upstreamStatus: response.status,
                apiKeyId: activeKey.id,
                apiKeyLabel: activeKey.shortLabel,
                modelUsed: activeModel,
              }
            );
          }

          // 2. UNAUTHORIZED (401) -> Mark key auth_failed, do NOT pretend it's token rotation
          if (mapped.code === 'UNAUTHORIZED') {
            keyPool.markAuthFailed(activeKey.id, mapped.message);
            throw mapped;
          }

          // 3. RPM RATE LIMIT (429) -> NEVER rotate keys! Surface clearly.
          if (mapped.code === 'RATE_LIMITED') {
            throw mapped;
          }

          // 4. Fallback-eligible model/provider errors (503, 502, 500, 404 model unavailable, unsupported image, or tier-restricted model 403)
          if (mapped.code === 'PROVIDER_UNAVAILABLE') {
            keyPool.markModelUnavailableTemporarily(
              activeModel,
              Math.max(20_000, (mapped.retryAfterSec ?? 0) * 1000)
            );
          }

          // 4. Only switch to fallback model on permanent model/capability mismatches (404 unavailable, unsupported image, tier limit);
          // NEVER burn a 2nd upstream RPM slot on transient 500/502/503/rate errors.
          const isModelTierRestricted =
            mapped.code === 'PERMISSION_DENIED' &&
            /\b(model|tier|plan|upgrade)\b/i.test(mapped.message);

          const nextFallbackModel = mIdx + 1 < modelQueue.length ? modelQueue[mIdx + 1] : undefined;
          const canUseFallbackModel =
            Boolean(nextFallbackModel) &&
            Date.now() + minAttemptFloorMs < deadlineMs &&
            (mapped.code === 'MODEL_UNAVAILABLE' ||
              mapped.code === 'UNSUPPORTED_IMAGE' ||
              isModelTierRestricted);

          if (canUseFallbackModel && nextFallbackModel) {
            if (!isRunningUnderUnitTest(Boolean(options.fetchImpl))) {
              console.info('[naraRouterService] switching_to_fallback_model', {
                fromModel: activeModel,
                toModel: nextFallbackModel,
                reasonCode: mapped.code,
                key: activeKey.id,
              });
            }
            lastError = mapped;
            continue modelLoop;
          }

          throw mapped;
        }

        if (!rawText.trim()) {
          const emptyErr = new NaraRouterServiceError(
            'NaraRouter returned an empty response body.',
            502,
            'EMPTY_RESPONSE',
            undefined,
            { upstreamStatus: response.status, apiKeyId: activeKey.id, apiKeyLabel: activeKey.shortLabel, modelUsed: activeModel }
          );
          keyPool.recordError({
            code: emptyErr.code,
            status: response.status,
            message: emptyErr.message,
            apiKeyId: activeKey.id,
            model: activeModel,
          });
          throw emptyErr;
        }

        let completion: ChatCompletionResponseShape;
        try {
          completion = JSON.parse(rawText) as ChatCompletionResponseShape;
        } catch {
          const jsonErr = new NaraRouterServiceError(
            'NaraRouter returned a non-JSON response payload.',
            502,
            'INVALID_JSON',
            undefined,
            { upstreamStatus: response.status, apiKeyId: activeKey.id, apiKeyLabel: activeKey.shortLabel, modelUsed: activeModel }
          );
          keyPool.recordError({
            code: jsonErr.code,
            status: response.status,
            message: jsonErr.message,
            apiKeyId: activeKey.id,
            model: activeModel,
          });
          throw jsonErr;
        }

        // Salvage/parse on the first response instead of sending a 2nd upstream AI request
        try {
          const result = parseNaraRouterAnalyzeResponse(completion, payload, hasImage, {
            allowTruncatedSalvage: true,
          });
          keyPool.clearModelUnavailable(activeModel);
          keyPool.recordSuccess(activeKey.id, activeModel, result.usage ?? null, quotaHeaders);
          return {
            ...result,
            provider: 'nararouter',
            routingTier,
            apiKeyId: activeKey.id,
            apiKeyLabel: activeKey.shortLabel,
            modelUsed: activeModel,
          };
        } catch (parseErr: unknown) {
          if (parseErr instanceof NaraRouterServiceError) {
            keyPool.recordError({
              code: parseErr.code,
              status: parseErr.status,
              message: parseErr.message,
              apiKeyId: activeKey.id,
              model: activeModel,
            });
            throw new NaraRouterServiceError(
              parseErr.message,
              parseErr.status,
              parseErr.code,
              parseErr.retryAfterSec,
              {
                upstreamStatus: response.status,
                apiKeyId: activeKey.id,
                apiKeyLabel: activeKey.shortLabel,
                modelUsed: activeModel,
              }
            );
          }
          throw parseErr;
        }
      } catch (err: unknown) {
        if (err instanceof NaraRouterServiceError) {
          throw err;
        }

        if (callerSignal?.aborted) {
          throw new NaraRouterServiceError('Request cancelled by client.', 499, 'CLIENT_CANCELLED');
        }

        const isAbort =
          timedOutLocally ||
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError');

        const wrapped = isAbort
          ? new NaraRouterServiceError(
              hasImage
                ? 'NaraRouter vision request timed out. Please retry or use Review / Edit to submit text.'
                : 'NaraRouter request timed out. Please retry.',
              504,
              'TIMEOUT',
              undefined,
              {
                timeoutLocation: hasImage
                  ? 'nararouter_vision_timeout'
                  : 'nararouter_upstream_timeout',
                apiKeyId: activeKey.id,
                apiKeyLabel: activeKey.shortLabel,
                modelUsed: activeModel,
              }
            )
          : new NaraRouterServiceError(
              'Unable to reach NaraRouter due to a network failure.',
              502,
              'NETWORK_ERROR',
              undefined,
              {
                timeoutLocation: 'nararouter_network_error',
                apiKeyId: activeKey.id,
                apiKeyLabel: activeKey.shortLabel,
                modelUsed: activeModel,
              }
            );

        keyPool.recordError({
          code: wrapped.code,
          status: wrapped.status,
          message: `${wrapped.message} (${formatErrorDetail(err)})`,
          apiKeyId: activeKey.id,
          model: activeModel,
        });

        // On timeout, do NOT burn another upstream RPM slot retrying or falling back; surface cleanly.
        if (isAbort) {
          throw wrapped;
        }

        // Bounded network retry only when connection failed before reaching upstream server
        if (networkAttempts + 1 < maxNetworkRetriesPerModel) {
          networkAttempts += 1;
          const expMs = baseBackoffMs * Math.pow(2, networkAttempts - 1);
          const delayMs = expMs + Math.round(rand() * Math.min(250, expMs * 0.5));
          if (Date.now() + delayMs + minAttemptFloorMs < deadlineMs) {
            lastError = wrapped;
            await sleep(delayMs);
            continue;
          }
        }

        throw wrapped;
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  throw (
    lastError ??
    new NaraRouterServiceError(
      'NaraRouter request failed after bounded retries.',
      502,
      'AI_UPSTREAM_ERROR'
    )
  );
}

/**
 * Safe lightweight connectivity check against NaraRouter /models endpoint.
 * Does NOT consume completion tokens or RPM budget.
 */
export async function testNaraRouterGateway(options: {
  fetchImpl?: typeof fetch;
  config?: NaraRouterRuntimeConfig;
} = {}): Promise<{
  reachable: boolean;
  status: number | null;
  latencyMs: number;
  modelCount: number | null;
  message: string;
}> {
  const config = options.config ?? getNaraRouterConfig();
  const fetchFn = options.fetchImpl ?? fetch;
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchFn(`${config.baseUrl}/models`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      return {
        reachable: false,
        status: res.status,
        latencyMs,
        modelCount: null,
        message: `Gateway responded with HTTP ${res.status}.`,
      };
    }
    const json = (await res.json()) as { data?: unknown[] };
    const modelCount = Array.isArray(json?.data) ? json.data.length : null;
    return {
      reachable: true,
      status: res.status,
      latencyMs,
      modelCount,
      message:
        modelCount !== null
          ? `Connected to NaraRouter (${modelCount} models available).`
          : 'Connected to NaraRouter gateway.',
    };
  } catch (err: unknown) {
    return {
      reachable: false,
      status: null,
      latencyMs: Date.now() - start,
      modelCount: null,
      message: sanitizeSecretMessage(
        err instanceof Error ? `Unable to reach NaraRouter: ${err.message}` : 'Unable to reach NaraRouter.'
      ).slice(0, 160),
    };
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeDiagnosticPayload(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeSecretMessage(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeDiagnosticPayload(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(api[-_]?key|secret|password|authorization|bearer|access[-_]?token|key[-_]?hash)/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeDiagnosticPayload(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function collectRelevantHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower.startsWith('x-ratelimit') ||
      lower.startsWith('x-quota') ||
      lower.startsWith('x-daily') ||
      lower.startsWith('x-token') ||
      lower.startsWith('x-usage') ||
      lower.startsWith('x-plan') ||
      lower.startsWith('x-tier') ||
      lower === 'retry-after'
    ) {
      out[lower] = sanitizeSecretMessage(value);
    }
  });
  return out;
}

export interface KeyProbeResult {
  id: string;
  label: string;
  shortLabel: string;
  maskedKey: string;
  meStatus: number | null;
  meData: unknown;
  usageStatus: number | null;
  usageData: unknown;
  quotaHeaders: Record<string, string>;
  error: string | null;
}

/**
 * Queries NaraRouter /v1/me and /v1/usage for each configured API key on the server.
 * Consumes 0 completion tokens and redacts all secrets before returning.
 */
export async function verifyNaraRouterKeys(options: {
  fetchImpl?: typeof fetch;
  config?: NaraRouterRuntimeConfig;
  keyPool?: NaraRouterKeyPool;
} = {}): Promise<{
  checkedAt: string;
  baseUrl: string;
  keys: KeyProbeResult[];
}> {
  const config = options.config ?? getNaraRouterConfig();
  const keyPool = options.keyPool ?? globalNaraRouterKeyPool;
  const fetchFn = options.fetchImpl ?? fetch;
  const slots = keyPool.getAllConfiguredCredentials();

  const probeEndpoint = async (url: string, apiKey: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          'User-Agent': 'practice-study-scanner',
        },
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown = null;
      if (text.trim()) {
        try {
          parsed = sanitizeDiagnosticPayload(JSON.parse(text));
        } catch {
          parsed = sanitizeSecretMessage(text).slice(0, 300);
        }
      }
      return {
        status: res.status,
        data: parsed,
        headers: collectRelevantHeaders(res.headers),
      };
    } catch (err: unknown) {
      return {
        status: null,
        data: null,
        headers: {} as Record<string, string>,
        error: sanitizeSecretMessage(err instanceof Error ? err.message : 'Request failed').slice(0, 160),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const results: KeyProbeResult[] = [];
  for (const slot of slots) {
    const [meRes, usageRes] = await Promise.all([
      probeEndpoint(`${config.baseUrl}/me`, slot.apiKey),
      probeEndpoint(`${config.baseUrl}/usage`, slot.apiKey),
    ]);
    results.push({
      id: slot.id,
      label: slot.label,
      shortLabel: slot.shortLabel,
      maskedKey: slot.maskedKey,
      meStatus: meRes.status,
      meData: meRes.data,
      usageStatus: usageRes.status,
      usageData: usageRes.data,
      quotaHeaders: { ...meRes.headers, ...usageRes.headers },
      error: meRes.error ?? usageRes.error ?? null,
    });
  }

  return {
    checkedAt: new Date().toISOString(),
    baseUrl: config.baseUrl,
    keys: results,
  };
}


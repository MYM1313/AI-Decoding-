import type { VerificationSummary } from '../src/types/study.ts';
import {
  classifyQuestionComplexity,
  parseOptionLabelAndBody,
  reconcileSourceOptions,
  sortOptionsChronologically,
  trySolveDeterministicFastPath,
  verifyPracticeAnalysis,
} from './practiceVerifier.ts';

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
}

export interface NvidiaRuntimeConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  visionModel: string;
  timeoutMs: number;
}

export const DEFAULT_NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const DEFAULT_NVIDIA_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export const DEFAULT_NVIDIA_TIMEOUT_MS = 24000;
export const MAX_NVIDIA_TIMEOUT_MS = 26000;
export const BACKEND_TOTAL_BUDGET_MS = 26000;
export const NODE_BACKEND_TOTAL_BUDGET_MS = 42000;

export function getBackendTotalBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  return env.VERCEL === '1' ? BACKEND_TOTAL_BUDGET_MS : NODE_BACKEND_TOTAL_BUDGET_MS;
}

const PLACEHOLDER_KEYS = new Set([
  'YOUR_NVIDIA_API_KEY',
  'MY_NVIDIA_API_KEY',
  'NVAPI_YOUR_KEY_HERE',
  'REPLACE_ME',
]);

export class NvidiaServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;
  readonly timeoutLocation?: string;
  readonly upstreamStatus?: number;

  constructor(
    message: string,
    status: number,
    code: string,
    retryAfterSec?: number,
    meta?: { timeoutLocation?: string; upstreamStatus?: number }
  ) {
    super(message);
    this.name = 'NvidiaServiceError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
    this.timeoutLocation = meta?.timeoutLocation;
    this.upstreamStatus = meta?.upstreamStatus;
  }
}

export function sanitizeUpstreamMessage(raw: string): string {
  return raw
    .replace(/nvapi-[A-Za-z0-9_-]{8,}/gi, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, '$1[REDACTED]');
}

function normalizeBaseUrl(rawUrl?: string): string {
  const candidate = rawUrl?.trim() || DEFAULT_NVIDIA_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new NvidiaServiceError(
      'NVIDIA_API_BASE_URL is not a valid URL.',
      500,
      'INVALID_CONFIG'
    );
  }

  const isLocalHost =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHost)) {
    throw new NvidiaServiceError(
      'NVIDIA_API_BASE_URL must use HTTPS (or HTTP for localhost NIM containers).',
      500,
      'INVALID_CONFIG'
    );
  }

  return parsed
    .toString()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '');
}

export function isNvidiaConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const key = env.NVIDIA_API_KEY?.trim();
  return Boolean(key && !PLACEHOLDER_KEYS.has(key.toUpperCase()));
}

function isRunningUnderUnitTest(hasMockFetch?: boolean): boolean {
  return (
    Boolean(hasMockFetch) ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.argv.includes('--test') ||
    process.execArgv.includes('--test')
  );
}

export function getNvidiaConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { requireApiKey?: boolean } = {}
): NvidiaRuntimeConfig {
  const apiKey = env.NVIDIA_API_KEY?.trim() ?? '';
  if (options.requireApiKey && (!apiKey || PLACEHOLDER_KEYS.has(apiKey.toUpperCase()))) {
    throw new NvidiaServiceError(
      'NVIDIA_API_KEY is not configured on the server. Add NVIDIA_API_KEY to your server environment variables.',
      503,
      'API_KEY_MISSING'
    );
  }

  const baseUrl = normalizeBaseUrl(env.NVIDIA_API_BASE_URL);
  const rawModel = env.NVIDIA_MODEL?.trim() || '';
  const modelIsUrl = /^https?:\/\//i.test(rawModel);
  if (modelIsUrl) {
    console.warn(
      `NVIDIA_MODEL appears to be a URL rather than a model ID; falling back to ${DEFAULT_NVIDIA_MODEL}.`
    );
  }
  const model = !rawModel || modelIsUrl ? DEFAULT_NVIDIA_MODEL : rawModel;

  const rawVisionModel = env.NVIDIA_VISION_MODEL?.trim() || '';
  const visionModel =
    !rawVisionModel || /^https?:\/\//i.test(rawVisionModel) ? model : rawVisionModel;

  const parsedTimeout = Number(env.NVIDIA_REQUEST_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout)
    ? Math.max(5000, Math.min(MAX_NVIDIA_TIMEOUT_MS, Math.round(parsedTimeout)))
    : DEFAULT_NVIDIA_TIMEOUT_MS;

  return {
    apiKey,
    baseUrl,
    model,
    visionModel,
    timeoutMs,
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

const SYSTEM_PROMPT = [
  'Rigorous academic practice-question solver and vision-OCR reasoning engine. Output strict JSON only with no markdown fences.',
  'Return a single JSON object in THIS EXACT KEY ORDER so you reason step-by-step in "explanation" BEFORE committing to "correctOption" and "answer":',
  '{"hasQuestion":boolean,"question":string,"options":string[],"explanation":string,"correctOption":string,"answer":string,"confidence":number,"ambiguity":string,"isIncomplete":boolean,"items":[{"question":string,"options":string[],"explanation":string,"correctOption":string,"answer":string}]}',
  '1. IGNORE EXAM CHROME, HEADERS & DISTRACTIONS: Discard test section titles (e.g. "SECTION - A", "PART 1: CHEMISTRY"), test booklet/series names ("Mock Test 4"), marking scheme rules ("Marks: +4 -1", "[+3, -1]"), question IDs ("Question ID: 104829"), browser tabs/URLs, clocks, phone screens/messages, UI buttons (Next/Prev/Submit), and any already-solved question. Focus exclusively on the unsolved question prompt and answer choices.',
  '2. VERBATIM TEXT, MATH FORMATTING & OPTION ORDER: Reproduce every word, variable, negative sign, mathematical sign/operator (+, -, −, *, ×, /, ÷, =, ≠, <, >, ≤, ≥, ±), fraction, exponent/power (x², x^n), subscript (H₂O, aₙ), bracket, root (√, ∛), punctuation mark, equation, and original line break (\\n) VERBATIM from the source text or pixels. NEVER replace words with similar-looking or guessed words, NEVER interchange similar-looking characters (e.g. O vs 0, l vs 1, - vs +, × vs x, < vs >), NEVER remove punctuation or math signs, NEVER alter symbol-to-number/variable relationships, and NEVER rewrite an equation into a different equation. Preserve exact negations (NOT, EXCEPT, FALSE, INCORRECT, LEAST), constraints, and units. Keep "options" in STRICT ORIGINAL VISUAL ORDER (A, B, C, D, E, F or 1-6) WITH exact original labels/prefixes — NEVER shuffle options, NEVER attach an option text to a different label, NEVER put the correct answer first, NEVER reorder alphabetically, and NEVER drop an option. Always match "correctOption" and "answer" to the exact printed option letter (e.g. if C is correct, return correctOption="C" and the exact option text). When options have no printed labels or badges, keep them in top-to-bottom / visual order without attaching swapped labels.',
  '3. FULL VS HALF-CUT QUESTION & MULTI-QUESTION: Support 4 options, >4 options, <4 options, or 0 options (open-ended). If 1 complete question and 1 half-cut fragment appear together, solve ONLY the complete question and ignore the half-cut fragment. If 2 complete unsolved questions appear together, solve BOTH at once in "items" (2 entries) AND summarize both in top-level fields ("Q1. ...\\n\\nQ2. ...", correctOption "1: <opt> | 2: <opt>", answer "Q1: <ans> | Q2: <ans>", explanation "Question 1: ...\\n\\nQuestion 2: ..."). For 1 question, omit "items".',
  '4. INDEPENDENTLY VERIFY BEFORE ANSWERING: For difficult academic problems, compute and double-check step-by-step in "explanation" BEFORE committing to "correctOption" and "answer". Verify arithmetic, algebraic manipulations, fractions, exponents, domain restrictions, division by zero, extraneous roots, units, negative constraints (NOT/EXCEPT), and factual claims. Match the verified conclusion against the exact option choices. If an option label is selected (e.g. "B"), provide both "correctOption": "B" and the exact option text in "answer". Only set correctOption="N/A" and confidence <= 0.45 if no option matches or question is incomplete. Use "" for ambiguity when clear.',
  '5. MISSING CONTEXT, AMBIGUOUS NOTATION, OR INCOMPLETE INPUTS: Do NOT invent missing figures, graphs, passages, or undefined variables, and NEVER silently guess visually ambiguous OCR characters (O/0, l/1) or precedence-ambiguous expressions like 6÷2(1+2). If a question references an unprovided diagram/table/passage or is blurred/cropped, abstain with correctOption="N/A", isIncomplete=true, confidence <= 0.35, clear ambiguity note, and start explanation with "Incomplete or blurry question — verification needed:".',
  '6. COMPLETELY UNREADABLE OR NO QUESTION: Only when completely blurred, fogged, blank, obstructed, or no question exists at all, set hasQuestion=false, question="", options=[], explanation="The text is completely unreadable due to heavy blur, fog, or framing. Adjust the camera/scan box or move to the next question.", correctOption="N/A", answer="Your question is not visible. Please move to the next question.", ambiguity="Completely blurred, fogged, or no visible question.", confidence=0, isIncomplete=false.',
].join('\n');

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
  response_format: { type: 'json_object' };
  chat_template_kwargs?: { enable_thinking: boolean };
}

export const MAX_OUTPUT_TOKENS_CEILING = 1600;

export function buildNvidiaChatCompletionPayload(
  payload: AnalyzeRequestPayload,
  config: Pick<NvidiaRuntimeConfig, 'model' | 'visionModel'>
): { body: ChatCompletionRequestBody; hasImage: boolean; selectedModel: string } {
  const hasImage = Boolean(payload.imageBase64 && payload.mimeType);
  const selectedModel = hasImage ? (config.visionModel || config.model) : config.model;
  const looksMultiQuestion =
    /\bQ2[.:]/i.test(payload.question ?? '') ||
    (payload.options ?? []).some((opt) => /^\[Q2\]/i.test(opt));

  const cleanQuestion = (payload.question?.trim() || payload.recognizedText?.trim() || '');
  const options = payload.options ?? [];
  const complexity =
    !hasImage && !looksMultiQuestion && cleanQuestion
      ? classifyQuestionComplexity(cleanQuestion, options)
      : 'moderate';

  const inputChars = cleanQuestion.length + options.join(' ').length;
  const echoTokenEstimate = Math.ceil(inputChars / 2.2);

  const simpleDefaultTokens =
    inputChars <= 160
      ? Math.min(300, Math.max(240, echoTokenEstimate + 170))
      : Math.min(1200, Math.max(360, echoTokenEstimate + 260));
  const moderateDefaultTokens =
    inputChars <= 160
      ? 450
      : Math.min(1400, Math.max(480, echoTokenEstimate + 320));
  const defaultTokens =
    looksMultiQuestion
      ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(820, echoTokenEstimate + 440))
      : hasImage
        ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(580, echoTokenEstimate + 360))
        : complexity === 'simple'
          ? simpleDefaultTokens
          : moderateDefaultTokens;

  const minFloorForInput =
    looksMultiQuestion
      ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(760, echoTokenEstimate + 380))
      : hasImage
        ? Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.max(640, echoTokenEstimate + 360))
        : inputChars <= 240
          ? 220
          : complexity === 'simple'
            ? Math.min(1200, echoTokenEstimate + 220)
            : Math.min(1400, echoTokenEstimate + 260);

  const targetTokens =
    payload.maxOutputTokens !== undefined
      ? Math.max(payload.maxOutputTokens, minFloorForInput)
      : defaultTokens;
  const maxTokens = Math.max(220, Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.round(targetTokens)));

  let userContent: ChatCompletionRequestBody['messages'][number]['content'];
  if (hasImage && payload.imageBase64 && payload.mimeType) {
    const hintText = payload.question?.trim()
      ? `\nReference text hint (verify every word, sign, symbol, equation, and line break directly from the image pixels without guessing): ${payload.question.trim().slice(0, 900)}`
      : '';
    const optsHint =
      payload.options && payload.options.length > 0
        ? `\nDetected option order hint (keep exact original label-to-text mapping and visual sequence):\n${payload.options.slice(0, 8).join('\n')}`
        : '';
    userContent = [
      {
        type: 'text',
        text:
          'Read the practice question(s) in this image directly from the pixels verbatim. Discard test headers, section titles (e.g. SECTION A), marking scheme rules (+4, -1), question IDs, browser chrome, and phone/desktop clutter. Reproduce every word, negative sign, operator (+, -, ×, ÷, =, ≠, <, >, ≤, ≥), fraction, superscript, subscript, bracket, root, equation, punctuation mark, and original line break (\\n) accurately without rewriting or substituting guessed words/symbols. Keep "options" in STRICT ORIGINAL VISUAL ORDER (matching the exact label-to-text association in the question; NEVER shuffle, NEVER reassign an option text to another label, and NEVER shift C into B). Solve and double-check in "explanation" BEFORE setting "correctOption" and "answer". If 1 full and 1 half-cut question appear, solve ONLY the full question. If 2 complete questions appear, solve BOTH in "items". Only set hasQuestion=false if completely unreadable.' +
          hintText +
          optsHint,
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
        ? `\nOptions (keep exact order, labels, text, and line breaks verbatim):\n${options.join('\n')}`
        : '';
    const rawBlock =
      payload.recognizedText &&
      payload.recognizedText.trim() !== cleanQuestion &&
      options.length === 0
        ? `\nContext:\n${payload.recognizedText.trim().slice(0, 1200)}`
        : '';
    const speedInstruction =
      complexity === 'simple' && !looksMultiQuestion
        ? 'Keep "explanation" concise (1-2 clear verified sentences) while preserving the exact input wording, signs, symbols, equations, and line breaks verbatim, confirming your answer matches the exact option, and close valid JSON completely.'
        : 'preserve the exact input wording, signs, symbols, equations, and line breaks verbatim, compute and double-check in "explanation" concisely (1-3 sentences) first, then commit to exact matching label in "correctOption" and "answer" and close valid JSON completely';
    userContent = `Question (do not rewrite words, signs, symbols, equations, or line breaks; ${speedInstruction}):\n${cleanQuestion}${optionsBlock}${rawBlock}`;
  }

  const body: ChatCompletionRequestBody = {
    model: selectedModel,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
    max_tokens: maxTokens,
    temperature: 0,
    top_p: 0.95,
    stream: false,
    response_format: { type: 'json_object' },
  };

  // Disable thinking tokens on NVIDIA Nemotron reasoning models so max_tokens is reserved for JSON output.
  if (/nemotron/i.test(selectedModel)) {
    body.chat_template_kwargs = { enable_thinking: false };
  }

  return { body, hasImage, selectedModel };
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') {
    return content.trim();
  }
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
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }
  const embeddedFenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  if (embeddedFenceMatch && embeddedFenceMatch[1]) {
    return embeddedFenceMatch[1].trim();
  }
  // Also strip leading ```json fence if closing ``` was truncated at finish_reason === 'length'
  const unclosedFenceMatch = /^```(?:json)?\s*([\s\S]*)$/i.exec(trimmed);
  if (unclosedFenceMatch && unclosedFenceMatch[1]) {
    return unclosedFenceMatch[1].trim();
  }
  return trimmed;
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

/**
 * Strictly extracts ONLY completely closed top-level JSON fields from a length-truncated
 * response. Never guesses or completes mid-string values, and only succeeds when all
 * required answer fields were already completely emitted before truncation.
 */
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
      if (endIdx >= cleaned.length) {
        // Primitive ran right up to EOF without delimiter (e.g. "tru" or truncated number)
        break;
      }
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
    typeof salvaged.explanation === 'string' &&
    salvaged.explanation.trim().length > 0 &&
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
  const hasAnyExplicitLabel = options.some((opt) => parseOptionLabelAndBody(opt, false).code !== null);
  if (hasAnyExplicitLabel) return options;

  // Avoid double-prefixing space-separated labels like "A 12", "B 15"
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

export interface ChatCompletionResponseShape {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: unknown;
      refusal?: string | null;
    };
  }>;
  error?: {
    message?: string;
    code?: string | number;
  };
}

function normalizeOptionCode(rawCode: unknown, options: string[], answer: string): string {
  if (typeof rawCode !== 'string') return 'N/A';
  const trimmed = rawCode.trim();
  if (!trimmed || /^(?:N\/A|NONE|NULL)$/i.test(trimmed)) {
    // Infer matching label (A-F or 1-6) when AI answered with exact option text but left correctOption as N/A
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
    }
    return 'N/A';
  }
  if (/^\d+\s*:/.test(trimmed)) {
    return trimmed.slice(0, 40);
  }
  const singleLetterMatch = /^(?:option\s*)?[([]?([A-F])(?:[).:\]]\s*|\s|$)/i.exec(trimmed);
  if (singleLetterMatch) {
    return singleLetterMatch[1].toUpperCase();
  }
  const singleNumMatch = /^(?:option\s*)?[([]?([1-6])(?:[).:\]]\s*|\s|$)/i.exec(trimmed);
  if (singleNumMatch) {
    return singleNumMatch[1];
  }
  return trimmed.slice(0, 40);
}

/**
 * Aligns correctOption & answer against chronologically ordered options (A-F or 1-6)
 * so an option at C ("C. This can be true") is never misreported as B when its text matches answer.
 */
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

  // If the AI returned only an option label in "answer" (e.g. "B" or "Option B") matching a known option,
  // expand answer to that option's full text instead of treating the label letter as mismatched prose.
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

  // If the AI's chosen label points to different option text while exactly one option
  // in chronological order matches the AI's answer text, align to that option's true label.
  if (!currentMatchesAns && exactMatches.length === 1 && exactMatches[0].code) {
    return {
      correctOption: exactMatches[0].code,
      answer: ansInfo.code ? exactMatches[0].rawBody : cleanAns,
    };
  }

  return { correctOption: code, answer: cleanAns };
}

export function parseNvidiaAnalyzeResponse(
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
      throw new NvidiaServiceError(
        `NVIDIA API error: ${sanitizeUpstreamMessage(completion.error.message).slice(0, 180)}`,
        502,
        'AI_UPSTREAM_ERROR'
      );
    }
    if (finishReason === 'length') {
      throw new NvidiaServiceError(
        'NVIDIA model output was truncated before returning an answer. Increase Output Token Budget in Settings and retry.',
        502,
        'TRUNCATED_RESPONSE'
      );
    }
    if (choice?.message?.refusal) {
      throw new NvidiaServiceError(
        'NVIDIA model declined to process this request.',
        422,
        'MODEL_REFUSAL'
      );
    }
    throw new NvidiaServiceError(
      'NVIDIA API returned an empty response.',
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
    } else if (finishReason === 'length') {
      if (options.allowTruncatedSalvage) {
        const salvaged = trySalvageTruncatedJson(cleanedJsonText, payload.question);
        if (salvaged) {
          parsed = salvaged;
          salvagedFromTruncation = true;
        } else {
          throw new NvidiaServiceError(
            'NVIDIA model response was truncated before completing valid JSON.',
            502,
            'TRUNCATED_RESPONSE'
          );
        }
      } else {
        throw new NvidiaServiceError(
          'NVIDIA model response was truncated before completing valid JSON.',
          502,
          'TRUNCATED_RESPONSE'
        );
      }
    } else {
      throw new NvidiaServiceError(
        'NVIDIA API returned malformed JSON output.',
        502,
        'INVALID_JSON'
      );
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NvidiaServiceError(
      'NVIDIA API returned an unexpected JSON structure.',
      502,
      'INVALID_RESPONSE_SCHEMA'
    );
  }

  let confidence =
    typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
      ? parsed.confidence
      : 0.5;
  if (confidence > 1 && confidence <= 100) {
    confidence = confidence / 100;
  }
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
      const reconciledOpts = ensureOptionPrefixesWhenUnlabeled(
        reconcileSourceOptions(srcItemOpts, rawItemOpts, { hasImage }).options,
        it.correctOption
      );
      const rawOpt = normalizeOptionCode(it.correctOption, reconciledOpts, ans);
      const alignedItem = alignOptionCodeWithAnswer(rawOpt, reconciledOpts, ans);
      if (!q || !alignedItem.answer) continue;

      const verifiedItem = verifyPracticeAnalysis({
        question: q,
        options: reconciledOpts,
        correctOption: alignedItem.correctOption,
        answer: alignedItem.answer,
        explanation: exp || `Answer is ${alignedItem.answer}.`,
        confidence,
        ambiguity: '',
        isIncomplete,
        hasImage,
        ocrConfidence: payload.ocrConfidence,
      });

      if (verifiedItem.isIncomplete) {
        isIncomplete = true;
      }
      if (verifiedItem.ambiguity) {
        itemVerificationWarnings.push(`Q${itemIdx + 1}: ${verifiedItem.ambiguity}`);
      }
      confidence = Math.min(confidence, verifiedItem.confidence);

      rawItems.push({
        question: q,
        options: verifiedItem.options,
        correctOption: verifiedItem.correctOption,
        answer: verifiedItem.answer,
        explanation: verifiedItem.explanation,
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

  if (!hasQuestion) {
    const fallbackUnreadableAnswer =
      'Your question is not visible. Please move to the next question.';
    const fallbackUnreadableExplanation =
      'The question could not be read due to heavy blur, camera fog, lighting, or framing. Adjust the camera/scan box or move to the next question.';
    return {
      hasQuestion: false,
      question: '',
      options: [],
      correctOption: 'N/A',
      answer:
        typeof parsed.answer === 'string' && parsed.answer.trim()
          ? parsed.answer.trim()
          : fallbackUnreadableAnswer,
      explanation:
        typeof parsed.explanation === 'string' && parsed.explanation.trim()
          ? parsed.explanation.trim()
          : fallbackUnreadableExplanation,
      confidence: 0,
      ambiguity:
        normalizeAmbiguity(parsed.ambiguity) ||
        'Question text is not visible or is completely unreadable.',
      isIncomplete: false,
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
    if (!explanation) {
      explanation = multiItems
        .map((it, idx) => `Question ${idx + 1}: ${it.explanation}`)
        .join('\n\n');
    }
    if (correctOption === 'N/A') {
      const codes = multiItems
        .map((it, idx) =>
          it.correctOption && it.correctOption !== 'N/A' ? `${idx + 1}: ${it.correctOption}` : ''
        )
        .filter(Boolean);
      if (codes.length > 0) {
        correctOption = codes.join(' | ').slice(0, 40);
      }
    }
    if (
      cleanedOptions.length === 0 ||
      !cleanedOptions.some((opt) => /^\[Q\d+\]/i.test(opt))
    ) {
      const groupedFromItems = multiItems.flatMap((it, idx) =>
        it.options.map((opt) => `[Q${idx + 1}] ${opt}`)
      );
      if (groupedFromItems.length > 0) {
        cleanedOptions = groupedFromItems;
      }
    }
  }

  const reconciledSingle = !multiItems
    ? reconcileSourceOptions(fallbackOptions, cleanedOptions, { hasImage })
    : { options: sortOptionsChronologically(cleanedOptions.length > 0 ? cleanedOptions : fallbackOptions) };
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
        if (/^[([]?(?:[A-Fa-f]|[1-6])[).:\]]\s+/.test(opt)) {
          return opt;
        }
        const fbPrefix = /^([(]?(?:[A-Fa-f]|[1-6])[).:\]]\s+)/.exec(sortedFallback[idx].trim());
        return fbPrefix ? `${fbPrefix[1]}${opt}` : opt;
      })
    );
  }
  let verificationSummary: VerificationSummary | undefined;
  if (!multiItems) {
    const normalizedCode = normalizeOptionCode(correctOption, finalOptions, answer);
    const aligned = alignOptionCodeWithAnswer(normalizedCode, finalOptions, answer);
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
    if (matchedOpt) {
      answer = parseOptionLabelAndBody(matchedOpt).body || matchedOpt;
    }
  }

  if (answer && !explanation) {
    explanation =
      correctOption && correctOption !== 'N/A'
        ? `Option ${correctOption} (${answer}) is the verified answer.`
        : `Verified answer: ${answer}.`;
  }

  if (!answer || !explanation) {
    throw new NvidiaServiceError(
      'NVIDIA response did not include required answer fields.',
      502,
      'INVALID_RESPONSE_SCHEMA'
    );
  }

  return {
    hasQuestion: true,
    question: finalQuestion,
    options: finalOptions,
    correctOption,
    answer,
    explanation,
    confidence: Number(confidence.toFixed(2)),
    ambiguity,
    isIncomplete,
    verification: verificationSummary,
    ...(multiItems ? { items: multiItems } : {}),
  };
}

export function mapNvidiaHttpError(
  status: number,
  rawBodyText: string,
  modelName: string,
  headers?: Headers | Record<string, string | undefined> | null,
  hasImage = false
): NvidiaServiceError {
  const retryAfterSec = extractRetryAfterSec(headers);
  let extractedMsg = rawBodyText;
  try {
    const parsed = JSON.parse(rawBodyText) as {
      error?: { message?: string } | string;
      message?: string;
      detail?: string;
    };
    if (typeof parsed.error === 'string') {
      extractedMsg = parsed.error;
    } else if (parsed.error && typeof parsed.error.message === 'string') {
      extractedMsg = parsed.error.message;
    } else if (typeof parsed.detail === 'string') {
      extractedMsg = parsed.detail;
    } else if (typeof parsed.message === 'string') {
      extractedMsg = parsed.message;
    }
  } catch {
    // Keep raw text when response body is not JSON
  }

  const safeMessage = sanitizeUpstreamMessage(extractedMsg || `HTTP ${status}`);

  if (status === 401) {
    return new NvidiaServiceError(
      'NVIDIA API authentication failed. Verify NVIDIA_API_KEY in your server environment variables.',
      401,
      'UNAUTHORIZED'
    );
  }
  if (status === 403) {
    return new NvidiaServiceError(
      'NVIDIA API access was denied. Check API key permissions or credits in your NVIDIA account.',
      403,
      'PERMISSION_DENIED'
    );
  }
  if (status === 404) {
    return new NvidiaServiceError(
      `Requested NVIDIA endpoint or model (${modelName}) is unavailable or not found.`,
      502,
      'MODEL_NOT_FOUND'
    );
  }
  if (status === 429) {
    const waitNote = retryAfterSec
      ? ` Retry after ~${retryAfterSec}s.`
      : ' Wait briefly or review your NVIDIA API quota.';
    return new NvidiaServiceError(
      `NVIDIA API quota or rate limit reached.${waitNote}`,
      429,
      'RATE_LIMITED',
      retryAfterSec
    );
  }
  if (status === 422) {
    return new NvidiaServiceError(
      hasImage
        ? 'The captured frame could not be processed by the NVIDIA vision model. Adjust lighting or use Review / Edit.'
        : `NVIDIA API could not process this request: ${safeMessage.slice(0, 180)}`,
      422,
      'UNPROCESSABLE_ENTITY'
    );
  }
  if (status === 400) {
    if (/degraded|unavailable|cannot be invoked/i.test(safeMessage)) {
      return new NvidiaServiceError(
        `NVIDIA model (${modelName}) is temporarily unavailable.`,
        503,
        'MODEL_UNAVAILABLE'
      );
    }
    return new NvidiaServiceError(
      `NVIDIA API rejected the request: ${safeMessage.slice(0, 180)}`,
      400,
      'BAD_UPSTREAM_REQUEST'
    );
  }
  if (status >= 500) {
    return new NvidiaServiceError(
      'NVIDIA API is experiencing a temporary server error. Please retry shortly.',
      502,
      'AI_UPSTREAM_ERROR',
      retryAfterSec
    );
  }

  return new NvidiaServiceError(
    `NVIDIA API returned an unexpected error (HTTP ${status}).`,
    502,
    'AI_UPSTREAM_ERROR',
    retryAfterSec,
    { upstreamStatus: status }
  );
}

export interface ExecuteNvidiaOptions {
  fetchImpl?: typeof fetch;
  config?: NvidiaRuntimeConfig;
  maxAttempts?: number;
  baseBackoffMs?: number;
  overallBudgetMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  jitterRandom?: () => number;
  signal?: AbortSignal;
  suppressFailureLog?: boolean;
}

function formatErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) {
    return 'unknown';
  }
  const cause = (err as Error & { cause?: unknown }).cause;
  let causePart = '';
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: string }).code;
    causePart = ` (${[code, cause.message].filter(Boolean).join(': ')})`;
  } else if (cause && typeof cause === 'object') {
    const rec = cause as { code?: unknown; message?: unknown };
    const parts = [
      typeof rec.code === 'string' ? rec.code : '',
      typeof rec.message === 'string' ? rec.message : '',
    ].filter(Boolean);
    if (parts.length > 0) {
      causePart = ` (${parts.join(': ')})`;
    }
  }
  return sanitizeUpstreamMessage(`${err.message}${causePart}`).slice(0, 220);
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

export async function executeNvidiaAnalysis(
  payload: AnalyzeRequestPayload,
  options: ExecuteNvidiaOptions = {}
): Promise<AnalyzeResponsePayload> {
  // Fast deterministic path: instant (<1ms), 100% independently verified solve for crisp math/logic questions
  const fastSolved = trySolveDeterministicFastPath({
    question: payload.question,
    options: payload.options,
    recognizedText: payload.recognizedText,
    ocrConfidence: payload.ocrConfidence,
    hasImage: Boolean(payload.imageBase64 && payload.mimeType),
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
    };
  }

  const config = options.config ?? getNvidiaConfig(process.env, { requireApiKey: true });
  if (!config.apiKey || PLACEHOLDER_KEYS.has(config.apiKey.toUpperCase())) {
    throw new NvidiaServiceError(
      'NVIDIA_API_KEY is not configured on the server. Add NVIDIA_API_KEY to your server environment variables.',
      503,
      'API_KEY_MISSING'
    );
  }

  const callerSignal = options.signal;
  if (callerSignal?.aborted) {
    throw new NvidiaServiceError('Request cancelled by client.', 499, 'CLIENT_CANCELLED');
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl
    ? (ms: number) => options.sleepImpl!(ms)
    : (ms: number) => defaultSleep(ms, callerSignal);
  const rand = options.jitterRandom ?? Math.random;
  const maxAttempts = Math.max(1, Math.min(4, options.maxAttempts ?? 3));
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 400);

  const { body, hasImage, selectedModel } = buildNvidiaChatCompletionPayload(
    payload,
    config
  );
  const endpoint = `${config.baseUrl}/chat/completions`;
  let currentBody: ChatCompletionRequestBody = body;
  let serializedBody = JSON.stringify(currentBody);
  const totalBudgetCeilingMs = getBackendTotalBudgetMs();
  const overallBudgetMs =
    options.overallBudgetMs ??
    Math.min(
      totalBudgetCeilingMs,
      Math.max(config.timeoutMs + 20, Math.round(config.timeoutMs * 1.45))
    );
  const requestStart = Date.now();
  const deadlineMs = requestStart + overallBudgetMs;
  const minAttemptFloorMs = Math.min(1000, Math.max(20, Math.floor(config.timeoutMs * 0.25)));

  let lastError: NvidiaServiceError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (callerSignal?.aborted) {
      throw new NvidiaServiceError('Request cancelled by client.', 499, 'CLIENT_CANCELLED');
    }
    const remainingBudgetMs = deadlineMs - Date.now();
    if (attempt > 1 && remainingBudgetMs <= minAttemptFloorMs) {
      if (!isRunningUnderUnitTest(Boolean(options.fetchImpl)) && !options.suppressFailureLog) {
        console.warn('[nvidiaService] budget_exhausted', {
          model: selectedModel,
          hasImage,
          attempt,
          status: 504,
          durationMs: Date.now() - requestStart,
          timeoutLocation: 'backend_budget_timeout',
          code: 'TIMEOUT',
        });
      }
      throw (
        lastError ??
        new NvidiaServiceError('NVIDIA API request timed out.', 504, 'TIMEOUT', undefined, {
          timeoutLocation: 'backend_budget_timeout',
        })
      );
    }

    const attemptTimeoutMs = Math.max(
      1,
      Math.min(config.timeoutMs, remainingBudgetMs)
    );
    const controller = new AbortController();
    let timedOutLocally = false;
    const onCallerAbort = () => controller.abort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOutLocally = true;
      controller.abort();
    }, attemptTimeoutMs);
    const attemptStart = Date.now();

    try {
      const response = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'study-vision-app',
        },
        body: serializedBody,
        signal: controller.signal,
      });

      const rawText = await response.text();
      const attemptDurationMs = Date.now() - attemptStart;

      if (!response.ok) {
        const mapped = mapNvidiaHttpError(
          response.status,
          rawText,
          selectedModel,
          response.headers,
          hasImage
        );
        const mappedWithMeta = new NvidiaServiceError(
          mapped.message,
          mapped.status,
          mapped.code,
          mapped.retryAfterSec,
          {
            timeoutLocation: response.status === 504 ? 'nvidia_upstream_gateway' : 'none',
            upstreamStatus: response.status,
          }
        );

        if (!isRunningUnderUnitTest(Boolean(options.fetchImpl)) && !options.suppressFailureLog) {
          console.warn('[nvidiaService] upstream_http_error', {
            model: selectedModel,
            hasImage,
            attempt,
            status: response.status,
            durationMs: attemptDurationMs,
            timeoutLocation: response.status === 504 ? 'nvidia_upstream_gateway' : 'none',
            code: mappedWithMeta.code,
            detail: sanitizeUpstreamMessage(rawText).slice(0, 200) || mappedWithMeta.message,
          });
        }

        const retryable =
          response.status === 429 ||
          response.status === 500 ||
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504;

        if (!retryable || attempt === maxAttempts) {
          throw mappedWithMeta;
        }

        if (mappedWithMeta.retryAfterSec && mappedWithMeta.retryAfterSec > 5) {
          throw mappedWithMeta;
        }

        const expMs = baseBackoffMs * Math.pow(2, attempt - 1);
        const jitterCeilingMs = Math.max(0, Math.min(350, Math.round(expMs * 0.5)));
        const jitterMs = Math.round(rand() * jitterCeilingMs);
        const delayMs = mappedWithMeta.retryAfterSec
          ? Math.min(4500, mappedWithMeta.retryAfterSec * 1000 + Math.round(rand() * 250))
          : expMs + jitterMs;

        if (Date.now() + delayMs + minAttemptFloorMs >= deadlineMs) {
          throw mappedWithMeta;
        }

        lastError = mappedWithMeta;
        await sleep(delayMs);
        continue;
      }

      if (!rawText.trim()) {
        console.warn('[nvidiaService] empty_response', {
          model: selectedModel,
          hasImage,
          attempt,
          status: response.status,
          durationMs: attemptDurationMs,
          timeoutLocation: 'none',
          code: 'EMPTY_RESPONSE',
        });
        throw new NvidiaServiceError(
          'NVIDIA API returned an empty response body.',
          502,
          'EMPTY_RESPONSE',
          undefined,
          { upstreamStatus: response.status }
        );
      }

      let completion: ChatCompletionResponseShape;
      try {
        completion = JSON.parse(rawText) as ChatCompletionResponseShape;
      } catch {
        console.warn('[nvidiaService] invalid_json', {
          model: selectedModel,
          hasImage,
          attempt,
          status: response.status,
          durationMs: attemptDurationMs,
          timeoutLocation: 'none',
          code: 'INVALID_JSON',
        });
        throw new NvidiaServiceError(
          'NVIDIA API returned non-JSON response payload.',
          502,
          'INVALID_JSON',
          undefined,
          { upstreamStatus: response.status }
        );
      }

      const isFinalAttempt =
        attempt === maxAttempts || currentBody.max_tokens >= MAX_OUTPUT_TOKENS_CEILING;
      try {
        return parseNvidiaAnalyzeResponse(completion, payload, hasImage, {
          allowTruncatedSalvage: isFinalAttempt,
        });
      } catch (parseErr: unknown) {
        if (
          parseErr instanceof NvidiaServiceError &&
          parseErr.code === 'TRUNCATED_RESPONSE'
        ) {
          if (!isFinalAttempt && Date.now() + minAttemptFloorMs < deadlineMs) {
            const prevMaxTokens = currentBody.max_tokens;
            const nextMaxTokens = Math.min(
              MAX_OUTPUT_TOKENS_CEILING,
              Math.max(prevMaxTokens * 2, prevMaxTokens + 500)
            );
            console.warn('[nvidiaService] truncated_response_retrying', {
              model: selectedModel,
              attempt,
              prevMaxTokens,
              nextMaxTokens,
              durationMs: attemptDurationMs,
            });
            const updatedMessages = currentBody.messages.map((msg) => {
              if (msg.role === 'user') {
                const suffix =
                  'Keep JSON compact and finish within max_tokens (short 1-2 sentence explanation, complete all closing braces).';
                if (typeof msg.content === 'string' && !/Keep JSON compact and finish within max_tokens/i.test(msg.content)) {
                  return {
                    ...msg,
                    content: `${msg.content}\n${suffix}`,
                  };
                }
                if (Array.isArray(msg.content)) {
                  return {
                    ...msg,
                    content: msg.content.map((part) =>
                      part.type === 'text' && !/Keep JSON compact and finish within max_tokens/i.test(part.text)
                        ? { ...part, text: `${part.text}\n${suffix}` }
                        : part
                    ),
                  };
                }
              }
              return msg;
            });
            currentBody = {
              ...currentBody,
              max_tokens: nextMaxTokens,
              messages: updatedMessages,
            };
            serializedBody = JSON.stringify(currentBody);
            lastError = parseErr;
            continue;
          }

          // Final fallback check: if budget ran out right after truncation, allow strict complete-field salvage once
          if (!isFinalAttempt) {
            return parseNvidiaAnalyzeResponse(completion, payload, hasImage, {
              allowTruncatedSalvage: true,
            });
          }
        }
        throw parseErr;
      }
    } catch (err: unknown) {
      if (err instanceof NvidiaServiceError) {
        throw err;
      }

      if (callerSignal?.aborted) {
        throw new NvidiaServiceError('Request cancelled by client.', 499, 'CLIENT_CANCELLED');
      }

      const attemptDurationMs = Date.now() - attemptStart;
      const isAbort =
        timedOutLocally ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');

      const timeoutLocation = isAbort
        ? hasImage
          ? 'nvidia_vision_upstream_timeout'
          : 'nvidia_upstream_timeout'
        : 'nvidia_network_error';

      const wrapped = isAbort
        ? new NvidiaServiceError(
            hasImage
              ? 'NVIDIA vision request timed out while processing the image. Please retry or use Review / Edit to submit text.'
              : 'NVIDIA API request timed out. Please retry.',
            504,
            'TIMEOUT',
            undefined,
            { timeoutLocation }
          )
        : new NvidiaServiceError(
            'Unable to reach NVIDIA API due to a network interruption.',
            502,
            'NETWORK_ERROR',
            undefined,
            { timeoutLocation }
          );

      const expMs = baseBackoffMs * Math.pow(2, attempt - 1);
      const jitterCeilingMs = Math.max(0, Math.min(350, Math.round(expMs * 0.5)));
      const jitterMs = Math.round(rand() * jitterCeilingMs);
      const delayMs = expMs + jitterMs;
      const canRetryWithinBudget =
        !isAbort &&
        attempt < maxAttempts &&
        Date.now() + delayMs + minAttemptFloorMs < deadlineMs;

      if (!isRunningUnderUnitTest(Boolean(options.fetchImpl)) && !options.suppressFailureLog) {
        const logPayload = {
          model: selectedModel,
          hasImage,
          attempt,
          status: wrapped.status,
          durationMs: attemptDurationMs,
          timeoutLocation,
          code: wrapped.code,
          detail: formatErrorDetail(err),
        };
        if (canRetryWithinBudget) {
          console.info('[nvidiaService] attempt_retrying', logPayload);
        } else {
          console.warn('[nvidiaService] request_failed', logPayload);
        }
      }

      // Do not retry a full upstream timeout; retrying a stalled request multiplies latency and breaches client/serverless limits.
      if (!canRetryWithinBudget) {
        throw wrapped;
      }

      lastError = wrapped;
      try {
        await sleep(delayMs);
      } catch (sleepErr: unknown) {
        const isSleepAbort =
          callerSignal?.aborted ||
          (sleepErr instanceof DOMException && sleepErr.name === 'AbortError') ||
          (sleepErr instanceof Error && sleepErr.name === 'AbortError');
        if (isSleepAbort) {
          throw new NvidiaServiceError('Request cancelled by client.', 499, 'CLIENT_CANCELLED');
        }
        throw sleepErr;
      }
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  throw (
    lastError ??
    new NvidiaServiceError(
      'NVIDIA API request failed after bounded retries.',
      502,
      'AI_UPSTREAM_ERROR'
    )
  );
}

export async function analyzePracticeQuestion(
  payload: AnalyzeRequestPayload,
  options: ExecuteNvidiaOptions = {}
): Promise<AnalyzeResponsePayload> {
  const hasImage = Boolean(payload.imageBase64 && payload.mimeType);
  const hasTextHint = Boolean(payload.question?.trim() || payload.recognizedText?.trim());
  let configTimeoutMs = options.config?.timeoutMs ?? DEFAULT_NVIDIA_TIMEOUT_MS;
  if (!options.config) {
    try {
      configTimeoutMs = getNvidiaConfig(process.env, { requireApiKey: false }).timeoutMs;
    } catch {
      configTimeoutMs = DEFAULT_NVIDIA_TIMEOUT_MS;
    }
  }
  const backendCeilingMs = getBackendTotalBudgetMs();
  const totalBudgetMs =
    options.overallBudgetMs ??
    Math.max(
      configTimeoutMs + 20,
      Math.min(backendCeilingMs, Math.round(configTimeoutMs * 1.75))
    );
  const totalDeadlineMs = Date.now() + totalBudgetMs;

  // When both a camera/uploaded image and readable OCR text are present, reserve room in the
  // shared backend budget so a stalled vision call fails over cleanly to fast text-only
  // analysis instead of burning the entire budget and triggering false request_failed errors.
  const canFallbackToText = hasImage && hasTextHint;
  const primaryVisionBudgetMs =
    totalBudgetMs >= 32000
      ? Math.min(totalBudgetMs - 10000, 26000)
      : totalBudgetMs >= 12000
        ? Math.min(totalBudgetMs - 6000, 19500)
        : Math.max(40, Math.floor(totalBudgetMs * 0.7));
  const primaryOptions: ExecuteNvidiaOptions = canFallbackToText
    ? {
        ...options,
        maxAttempts: Math.min(options.maxAttempts ?? 3, 2),
        overallBudgetMs: primaryVisionBudgetMs,
        config: options.config
          ? {
              ...options.config,
              timeoutMs: Math.min(options.config.timeoutMs, primaryVisionBudgetMs),
            }
          : options.config,
        suppressFailureLog: true,
      }
    : options;

  try {
    return await executeNvidiaAnalysis(payload, primaryOptions);
  } catch (err: unknown) {
    const isRecoverableVisionFailure =
      err instanceof NvidiaServiceError &&
      err.code !== 'API_KEY_MISSING' &&
      err.code !== 'CLIENT_CANCELLED' &&
      err.status !== 401 &&
      err.status !== 403 &&
      err.status !== 429 &&
      (err.code === 'TIMEOUT' ||
        err.code === 'NETWORK_ERROR' ||
        err.code === 'AI_UPSTREAM_ERROR' ||
        err.code === 'EMPTY_RESPONSE' ||
        err.code === 'INVALID_JSON' ||
        err.code === 'TRUNCATED_RESPONSE' ||
        err.status === 422 ||
        err.status === 502 ||
        err.status === 503 ||
        err.status === 504);

    const remainingBudgetMs = totalDeadlineMs - Date.now();
    if (canFallbackToText && isRecoverableVisionFailure && remainingBudgetMs > 50) {
      if (!isRunningUnderUnitTest(Boolean(options.fetchImpl))) {
        console.info('[nvidiaService] vision_request_recovering_to_text', {
          code: err.code,
          status: err.status,
          remainingBudgetMs,
        });
      }
      const textOnlyPayload: AnalyzeRequestPayload = {
        ...payload,
        imageBase64: undefined,
        mimeType: undefined,
        question: payload.question?.trim() || payload.recognizedText?.trim(),
      };
      return await executeNvidiaAnalysis(textOnlyPayload, {
        ...options,
        overallBudgetMs: remainingBudgetMs,
      });
    }

    if (
      canFallbackToText &&
      !isRunningUnderUnitTest(Boolean(options.fetchImpl)) &&
      err instanceof NvidiaServiceError &&
      err.code !== 'CLIENT_CANCELLED'
    ) {
      console.warn('[nvidiaService] request_failed', {
        hasImage: true,
        status: err.status,
        timeoutLocation: err.timeoutLocation ?? 'none',
        code: err.code,
        detail: err.message,
      });
    }

    throw err;
  }
}

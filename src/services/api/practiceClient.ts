import type { AnalyzeResponse, RoutingTier } from '../../types/study';
import { computeContentFingerprint } from '../../utils/mcqParser';
import {
  inspectDecodedImageDimensions,
  validatePracticeTextSubmission,
} from '../../utils/questionValidation';
import { devLog, devWarn } from '../../utils/devLogger';

export interface AnalyzePayload {
  question?: string;
  options?: string[];
  recognizedText?: string;
  ocrConfidence?: number;
  imageBase64?: string;
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
  maxOutputTokens?: number;
  questionFingerprint?: string;
}

export interface AnalyzeClientResult {
  data: AnalyzeResponse;
  durationMs: number;
  fingerprint: string;
}

export type PracticeApiErrorCode =
  | 'NETWORK_ERROR'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'PROVIDER_UNAVAILABLE'
  | 'MODEL_UNAVAILABLE'
  | 'UNSUPPORTED_IMAGE'
  | 'AUTH_ERROR'
  | 'PERMISSION_DENIED'
  | 'BAD_REQUEST'
  | 'TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'API_ERROR';

export class PracticeApiError extends Error {
  readonly code: PracticeApiErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly apiKeyId?: string;
  readonly apiKeyLabel?: string;
  readonly modelUsed?: string;

  constructor(
    message: string,
    code: PracticeApiErrorCode,
    status?: number,
    retryAfterMs?: number,
    meta?: { apiKeyId?: string; apiKeyLabel?: string; modelUsed?: string }
  ) {
    super(message);
    this.name = 'PracticeApiError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.apiKeyId = meta?.apiKeyId;
    this.apiKeyLabel = meta?.apiKeyLabel;
    this.modelUsed = meta?.modelUsed;
  }
}

/**
 * Parses an HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(120_000, Math.round(seconds * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diff = parsedDate - nowMs;
    if (diff > 0) {
      return Math.min(120_000, diff);
    }
  }

  return undefined;
}

export const DEFAULT_CLIENT_TIMEOUT_MS = 48000;

export type TimeoutLocation =
  | 'client_timeout'
  | 'backend_or_provider_timeout'
  | 'client_network_error'
  | 'none';

export interface AnalyzeRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  jitterRandom?: () => number;
}

interface InFlightEntry {
  promise: Promise<AnalyzeClientResult>;
  controller: AbortController;
  subscribers: number;
  startedAtMs: number;
  maxAgeMs: number;
}

const inFlightRequests = new Map<string, InFlightEntry>();

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function shouldLogClientWarn(fetchImpl?: typeof fetch): boolean {
  if (fetchImpl) return false;
  if (typeof process !== 'undefined') {
    if (process.env?.NODE_TEST_CONTEXT || process.argv?.includes('--test') || process.execArgv?.includes('--test')) {
      return false;
    }
  }
  return true;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function awaitEntryWithCallerSignal(
  dedupKey: string,
  entry: InFlightEntry,
  signal?: AbortSignal
): Promise<AnalyzeClientResult> {
  if (!signal) {
    return entry.promise;
  }
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  entry.subscribers += 1;
  return new Promise<AnalyzeClientResult>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener('abort', onCallerAbort);
    };

    const onCallerAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0) {
        inFlightRequests.delete(dedupKey);
        entry.controller.abort();
      }
      reject(new DOMException('Aborted', 'AbortError'));
    };

    signal.addEventListener('abort', onCallerAbort, { once: true });

    entry.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        reject(err);
      }
    );
  });
}

export interface NaraRouterKeyStatus {
  id: string;
  label: string;
  shortLabel: string;
  envVar: string;
  maskedKey: string;
  configured: boolean;
  status: 'active' | 'standby' | 'quota_exhausted' | 'auth_failed' | 'unconfigured';
  requests: number;
  successes: number;
  failures: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usageReportedCount: number;
  providerQuotaRemaining: number | null;
  providerQuotaLimit: number | null;
  providerQuotaResetAt: string | null;
  exhaustedAt: string | null;
  exhaustedReason: string | null;
  lastUsedAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

export interface NaraRouterRecentError {
  timestamp: string;
  code: string;
  status: number | null;
  apiKeyId: string | null;
  apiKeyLabel: string | null;
  model: string | null;
  message: string;
}

export interface NaraRouterStatusResponse {
  provider: 'nararouter';
  connectionStatus: 'connected' | 'unconfigured' | 'degraded' | 'quota_exhausted' | 'error';
  configValid: boolean;
  baseUrl: string;
  models: {
    primary: string;
    vision: string;
    fast?: string | null;
    reasoning?: string | null;
    fallback: string | null;
  };
  timeoutMs: number;
  rateLimit: {
    requestsInWindow: number;
    maxRequestsPerMinute: number;
    remainingInWindow: number;
    queueDepth: number;
    maxQueueSize: number;
    nextSlotAvailableInMs: number;
    totalAllowed: number;
    totalQueued: number;
    totalRejected: number;
  };
  deduplication: {
    executions: number;
    cacheHits: number;
    coalescedHits: number;
    inFlightCount: number;
    completedCount: number;
  };
  credentials: {
    configuredCount: number;
    activeKeyId: string | null;
    activeKeyLabel: string | null;
    allKeysExhausted: boolean;
    keys: NaraRouterKeyStatus[];
  };
  usage: {
    totalRequests: number;
    totalSuccesses: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalTokens: number;
    usageAvailableFromProvider: boolean;
    providerQuota: {
      remaining: number | null;
      limit: number | null;
      resetAt: string | null;
    };
  };
  lastSuccess: {
    timestamp: string;
    apiKeyId: string | null;
    apiKeyLabel: string | null;
    model: string | null;
  } | null;
  lastError: NaraRouterRecentError | null;
  recentErrors: NaraRouterRecentError[];
  serverScopeNote: string;
}

export interface NaraRouterGatewayTestResponse {
  reachable: boolean;
  status: number | null;
  latencyMs: number;
  modelCount?: number;
  message: string;
  checkedAt?: string;
}

export async function checkApiHealth(): Promise<{
  ok: boolean;
  aiConfigured: boolean;
  model: string;
  provider?: string;
  fallbackModel?: string | null;
  activeKeyLabel?: string | null;
  rpmUsed?: number;
  rpmLimit?: number;
}> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) {
      return { ok: false, aiConfigured: false, model: 'unknown' };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      provider?: string;
      aiConfigured?: boolean;
      model?: string;
      fallbackModel?: string | null;
      activeKeyLabel?: string | null;
      rpmUsed?: number;
      rpmLimit?: number;
    };
    return {
      ok: Boolean(data.ok),
      provider: typeof data.provider === 'string' ? data.provider : 'nararouter',
      aiConfigured: Boolean(data.aiConfigured),
      model: typeof data.model === 'string' ? data.model : 'unknown',
      fallbackModel: typeof data.fallbackModel === 'string' ? data.fallbackModel : null,
      activeKeyLabel: typeof data.activeKeyLabel === 'string' ? data.activeKeyLabel : null,
      rpmUsed: typeof data.rpmUsed === 'number' ? data.rpmUsed : undefined,
      rpmLimit: typeof data.rpmLimit === 'number' ? data.rpmLimit : undefined,
    };
  } catch {
    return { ok: false, aiConfigured: false, model: 'offline' };
  }
}

export async function fetchNaraRouterStatus(): Promise<NaraRouterStatusResponse> {
  const res = await fetch('/api/nararouter/status', { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Failed to load NaraRouter status (HTTP ${res.status}).`);
  }
  return (await res.json()) as NaraRouterStatusResponse;
}

export async function testNaraRouterConnection(): Promise<NaraRouterGatewayTestResponse> {
  const res = await fetch('/api/nararouter/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const data = (await res.json().catch(() => null)) as NaraRouterGatewayTestResponse | null;
  if (!data || typeof data.reachable !== 'boolean') {
    throw new Error(`Gateway test returned an invalid response (HTTP ${res.status}).`);
  }
  return data;
}

export async function resetNaraRouterQuota(keyId?: string): Promise<NaraRouterStatusResponse> {
  const res = await fetch('/api/nararouter/reset-quota', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(keyId ? { keyId } : {}),
  });
  const data = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    status?: NaraRouterStatusResponse;
  } | null;
  if (!res.ok || !data?.status) {
    throw new Error(data?.error || `Failed to reset credential status (HTTP ${res.status}).`);
  }
  return data.status;
}

export async function analyzePracticeQuestionRequest(
  payload: AnalyzePayload,
  options: AnalyzeRequestOptions = {}
): Promise<AnalyzeClientResult> {
  if (options.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  if (!payload.imageBase64) {
    const textValidation = validatePracticeTextSubmission({
      question: payload.question,
      options: payload.options,
      recognizedText: payload.recognizedText,
    });
    if (!textValidation.valid) {
      throw new PracticeApiError(textValidation.reason, 'BAD_REQUEST', 400);
    }
  } else {
    const imgCheck = inspectDecodedImageDimensions(
      payload.imageBase64,
      payload.mimeType ?? 'image/jpeg'
    );
    if (!imgCheck.valid) {
      throw new PracticeApiError(
        imgCheck.reason || 'Invalid or blank image.',
        'BAD_REQUEST',
        400
      );
    }
  }

  const canonicalTextFingerprint =
    payload.question && payload.question.trim().length >= 4
      ? computeContentFingerprint(payload.question, payload.options ?? [])
      : (payload.questionFingerprint ?? '');

  const dedupKey = payload.imageBase64
    ? (() => {
        const len = payload.imageBase64.length;
        const mid = Math.max(0, Math.floor(len / 2) - 24);
        return `img_${len}_${payload.imageBase64.slice(0, 48)}_${payload.imageBase64.slice(mid, mid + 48)}_${payload.imageBase64.slice(-48)}_${canonicalTextFingerprint}`;
      })()
    : `text:${canonicalTextFingerprint || computeContentFingerprint(payload.question ?? '', payload.options ?? [])}`;

  const existing = inFlightRequests.get(dedupKey);
  if (existing) {
    const isStale = Date.now() - existing.startedAtMs > existing.maxAgeMs;
    if (existing.controller.signal.aborted || isStale) {
      inFlightRequests.delete(dedupKey);
      if (!existing.controller.signal.aborted) {
        existing.controller.abort();
      }
    } else {
      return awaitEntryWithCallerSignal(dedupKey, existing, options.signal);
    }
  }

  const controller = new AbortController();
  const fetchFn = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl ?? defaultSleep;
  const rand = options.jitterRandom ?? Math.random;
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS);
  const maxAttempts = Math.max(1, Math.min(3, options.maxAttempts ?? 2));
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 450);

  const run = async (): Promise<AnalyzeClientResult> => {
    const start = performance.now();
    const deadlineMs = Date.now() + timeoutMs;
    const minAttemptFloorMs = Math.min(1500, Math.max(20, Math.floor(timeoutMs * 0.25)));
    let timedOutLocally = false;
    const timeoutId = setTimeout(() => {
      timedOutLocally = true;
      controller.abort();
    }, timeoutMs);

    devLog('api-analyze-start', {
      mode: payload.imageBase64 ? 'vision-image' : 'text',
      questionChars: payload.question?.length ?? 0,
      imageKb: payload.imageBase64
        ? Math.round((payload.imageBase64.length * 3) / 4 / 1024)
        : 0,
    });

    const serializedBody = JSON.stringify({
      question: payload.question,
      options: payload.options,
      recognizedText: payload.recognizedText,
      ocrConfidence: payload.ocrConfidence,
      imageBase64: payload.imageBase64,
      mimeType: payload.mimeType,
      maxOutputTokens: payload.maxOutputTokens,
      ...(canonicalTextFingerprint ? { questionFingerprint: canonicalTextFingerprint } : {}),
    });

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let response: Response;
        try {
          response = await fetchFn('/api/practice/analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: serializedBody,
            signal: controller.signal,
          });
        } catch (fetchErr: unknown) {
          if (controller.signal.aborted || isAbortError(fetchErr)) {
            throw fetchErr;
          }
          const networkErr = new PracticeApiError(
            'Network error: Unable to reach the AI analysis backend. Check your connection and retry.',
            'NETWORK_ERROR'
          );
          const elapsedMs = Math.round(performance.now() - start);
          if (shouldLogClientWarn(options.fetchImpl)) {
            console.warn('[practiceClient] analyze_error', {
              code: networkErr.code,
              status: undefined,
              attempt,
              durationMs: elapsedMs,
              timeoutLocation: 'client_network_error' satisfies TimeoutLocation,
              detail: fetchErr instanceof Error ? fetchErr.message.slice(0, 160) : 'network_failure',
            });
          }

          if (attempt < maxAttempts) {
            const expMs = baseBackoffMs * Math.pow(2, attempt - 1);
            const jitterCeiling = Math.max(0, Math.min(300, Math.round(expMs * 0.5)));
            const delayMs = expMs + Math.round(rand() * jitterCeiling);
            if (Date.now() + delayMs + minAttemptFloorMs < deadlineMs) {
              await sleep(delayMs);
              continue;
            }
          }
          throw networkErr;
        }

        const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
        let rawBodyText = '';
        try {
          rawBodyText = await response.text();
        } catch (readErr: unknown) {
          if (controller.signal.aborted || isAbortError(readErr)) {
            throw readErr;
          }
          throw new PracticeApiError(
            'Network error while reading analysis response. Please retry.',
            'NETWORK_ERROR',
            response.status
          );
        }

        let body: (Partial<AnalyzeResponse> & { error?: string; code?: string }) | null = null;
        if (rawBodyText.trim()) {
          try {
            const parsed = JSON.parse(rawBodyText) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              body = parsed as Partial<AnalyzeResponse> & { error?: string; code?: string };
            }
          } catch {
            body = null;
          }
        }

        const headerApiKeyId = response.headers.get('X-Api-Key-Id') || undefined;
        const headerApiKeyLabel = response.headers.get('X-Api-Key-Label') || undefined;
        const headerModelUsed = response.headers.get('X-Model-Used') || undefined;
        const errorMeta = {
          apiKeyId:
            typeof body?.apiKeyId === 'string' && body.apiKeyId ? body.apiKeyId : headerApiKeyId,
          apiKeyLabel:
            typeof body?.apiKeyLabel === 'string' && body.apiKeyLabel
              ? body.apiKeyLabel
              : headerApiKeyLabel,
          modelUsed:
            typeof body?.modelUsed === 'string' && body.modelUsed
              ? body.modelUsed
              : headerModelUsed,
        };

        const elapsedMs = Math.round(performance.now() - start);

        if (!response.ok) {
          const backendCode = body?.code;
          const logWarn = (code: string, message: string, timeoutLocation: TimeoutLocation = 'none') => {
            if (shouldLogClientWarn(options.fetchImpl)) {
              console.warn('[practiceClient] analyze_error', {
                code,
                status: response.status,
                attempt,
                durationMs: elapsedMs,
                timeoutLocation,
                apiKeyLabel: errorMeta.apiKeyLabel ?? null,
                model: errorMeta.modelUsed ?? null,
                detail: message.slice(0, 180),
              });
            }
          };

          if (response.status === 504 || backendCode === 'TIMEOUT') {
            const timeoutErr = new PracticeApiError(
              body?.error || 'Analysis request timed out. Please retry.',
              'TIMEOUT',
              response.status,
              retryAfterMs,
              errorMeta
            );
            logWarn(timeoutErr.code, timeoutErr.message, 'backend_or_provider_timeout');
            throw timeoutErr;
          }

          if (backendCode === 'QUOTA_EXCEEDED' || backendCode === 'RESOURCE_EXHAUSTED') {
            const quotaErr = new PracticeApiError(
              body?.error || 'NaraRouter token quota is exhausted across configured API keys.',
              'QUOTA_EXCEEDED',
              response.status,
              retryAfterMs,
              errorMeta
            );
            logWarn(quotaErr.code, quotaErr.message);
            throw quotaErr;
          }

          if (response.status === 429 || backendCode === 'RATE_LIMITED') {
            const rateErr = new PracticeApiError(
              body?.error || 'Rate limit reached (max 30 requests per minute). Wait briefly before retrying.',
              'RATE_LIMITED',
              response.status,
              retryAfterMs ?? 5000,
              errorMeta
            );
            logWarn(rateErr.code, rateErr.message);
            throw rateErr;
          }

          if (backendCode === 'MODEL_UNAVAILABLE') {
            const modelErr = new PracticeApiError(
              body?.error || 'Configured NaraRouter model is currently unavailable.',
              'MODEL_UNAVAILABLE',
              response.status,
              retryAfterMs,
              errorMeta
            );
            logWarn(modelErr.code, modelErr.message);
            throw modelErr;
          }

          if (
            response.status === 503 ||
            backendCode === 'PROVIDER_UNAVAILABLE' ||
            backendCode === 'SAFETY_SCREENING_UNAVAILABLE' ||
            backendCode === 'SERVICE_UNAVAILABLE'
          ) {
            const unavailableErr = new PracticeApiError(
              body?.error ||
                'NaraRouter provider service is temporarily unavailable (HTTP 503). Please retry shortly.',
              'PROVIDER_UNAVAILABLE',
              response.status,
              retryAfterMs ?? 15_000,
              errorMeta
            );
            logWarn(backendCode || unavailableErr.code, unavailableErr.message);
            throw unavailableErr;
          }

          if (backendCode === 'UNSUPPORTED_IMAGE' || backendCode === 'IMAGE_TOO_LARGE') {
            const imgErr = new PracticeApiError(
              body?.error || 'Unsupported or oversized image input.',
              'UNSUPPORTED_IMAGE',
              response.status,
              retryAfterMs,
              errorMeta
            );
            logWarn(backendCode, imgErr.message);
            throw imgErr;
          }

          if (response.status === 401 || backendCode === 'UNAUTHORIZED') {
            const authErr = new PracticeApiError(
              body?.error || 'NaraRouter authentication failed (HTTP 401). Check server API keys.',
              'AUTH_ERROR',
              response.status,
              retryAfterMs,
              errorMeta
            );
            logWarn(backendCode || authErr.code, authErr.message);
            throw authErr;
          }

          if (response.status === 403 || backendCode === 'PERMISSION_DENIED') {
            const permErr = new PracticeApiError(
              body?.error || 'NaraRouter denied access to this model or credential (HTTP 403).',
              'PERMISSION_DENIED',
              response.status,
              retryAfterMs,
              errorMeta
            );
            logWarn(backendCode || permErr.code, permErr.message);
            throw permErr;
          }

          if (response.status === 400 || backendCode === 'BAD_REQUEST') {
            const badErr = new PracticeApiError(
              body?.error || 'Invalid practice analysis request (HTTP 400).',
              'BAD_REQUEST',
              response.status,
              retryAfterMs,
              errorMeta
            );
            logWarn(backendCode || badErr.code, badErr.message);
            throw badErr;
          }

          if (backendCode === 'NETWORK_ERROR') {
            const netErr = new PracticeApiError(
              body?.error || 'Network failure connecting to NaraRouter.',
              'NETWORK_ERROR',
              response.status,
              retryAfterMs,
              errorMeta
            );
            logWarn(backendCode, netErr.message);
            throw netErr;
          }

          const apiErr = new PracticeApiError(
            body?.error || `Analysis failed with HTTP ${response.status}.`,
            'API_ERROR',
            response.status,
            retryAfterMs,
            errorMeta
          );
          logWarn(backendCode || apiErr.code, apiErr.message);

          // Only retry raw non-JSON gateway 502 hiccups without a backend error code.
          // Never retry 400, 401, 403, 429, 503, 504, or structured backend errors.
          const isTransientGatewayHiccup = response.status === 502 && !backendCode;

          if (isTransientGatewayHiccup && attempt < maxAttempts) {
            const expMs = baseBackoffMs * Math.pow(2, attempt - 1);
            const jitterCeiling = Math.max(0, Math.min(300, Math.round(expMs * 0.5)));
            const delayMs = expMs + Math.round(rand() * jitterCeiling);
            if (Date.now() + delayMs + minAttemptFloorMs < deadlineMs) {
              await sleep(delayMs);
              continue;
            }
          }

          throw apiErr;
        }

        if (!body) {
          const invalidErr = new PracticeApiError(
            'Server returned an empty or malformed response.',
            'INVALID_RESPONSE',
            response.status
          );
          if (shouldLogClientWarn(options.fetchImpl)) {
            console.warn('[practiceClient] analyze_error', {
              code: invalidErr.code,
              status: response.status,
              attempt,
              durationMs: elapsedMs,
              timeoutLocation: 'none' satisfies TimeoutLocation,
              detail: invalidErr.message,
            });
          }
          throw invalidErr;
        }

        const hasQuestion = body.hasQuestion !== false;

        if (
          hasQuestion &&
          (typeof body.answer !== 'string' ||
            (body.explanation !== undefined && typeof body.explanation !== 'string') ||
            typeof body.correctOption !== 'string')
        ) {
          const invalidSchemaErr = new PracticeApiError(
            'Server returned an unexpected analysis format.',
            'INVALID_RESPONSE',
            response.status
          );
          if (shouldLogClientWarn(options.fetchImpl)) {
            console.warn('[practiceClient] analyze_error', {
              code: invalidSchemaErr.code,
              status: response.status,
              attempt,
              durationMs: elapsedMs,
              timeoutLocation: 'none' satisfies TimeoutLocation,
              detail: invalidSchemaErr.message,
            });
          }
          throw invalidSchemaErr;
        }

        const headerDuration = Number(response.headers.get('X-Processing-Duration-Ms'));
        const durationMs =
          Number.isFinite(headerDuration) && headerDuration > 0 ? headerDuration : elapsedMs;

        const cleanedOptions = Array.isArray(body.options)
          ? body.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
          : (payload.options ?? []);

        const cleanQuestion =
          typeof body.question === 'string' && body.question.trim()
            ? body.question.trim()
            : (payload.question ?? '').trim();

        const rawItems = Array.isArray(body.items)
          ? body.items.filter(
              (it): it is NonNullable<AnalyzeResponse['items']>[number] =>
                Boolean(
                  it &&
                    typeof it === 'object' &&
                    typeof it.question === 'string' &&
                    it.question.trim() &&
                    typeof it.answer === 'string' &&
                    it.answer.trim()
                )
            )
          : undefined;

        const resolvedProvider =
          body.provider === 'nararouter' || body.provider === 'local-fast-path'
            ? body.provider
            : undefined;
        const headerRoutingTier = response.headers.get('X-Routing-Tier');
        const rawRoutingTier =
          typeof body.routingTier === 'string' ? body.routingTier : headerRoutingTier;
        const resolvedRoutingTier: RoutingTier | undefined =
          rawRoutingTier === 'instant-local' ||
          rawRoutingTier === 'fast-easy' ||
          rawRoutingTier === 'balanced-moderate' ||
          rawRoutingTier === 'deep-math'
            ? rawRoutingTier
            : undefined;
        const resolvedApiKeyId =
          typeof body.apiKeyId === 'string' && body.apiKeyId.trim()
            ? body.apiKeyId.trim()
            : headerApiKeyId;
        const resolvedApiKeyLabel =
          typeof body.apiKeyLabel === 'string' && body.apiKeyLabel.trim()
            ? body.apiKeyLabel.trim()
            : headerApiKeyLabel;
        const resolvedModelUsed =
          typeof body.modelUsed === 'string' && body.modelUsed.trim()
            ? body.modelUsed.trim()
            : headerModelUsed;
        const rawUsage = body.usage;
        const resolvedUsage =
          rawUsage &&
          typeof rawUsage === 'object' &&
          typeof rawUsage.promptTokens === 'number' &&
          typeof rawUsage.completionTokens === 'number' &&
          typeof rawUsage.totalTokens === 'number'
            ? rawUsage
            : undefined;

        const data: AnalyzeResponse = {
          hasQuestion,
          question: cleanQuestion,
          options: cleanedOptions.length > 0 ? cleanedOptions : (payload.options ?? []),
          correctOption: (typeof body.correctOption === 'string' ? body.correctOption : 'N/A').trim(),
          answer: (typeof body.answer === 'string' ? body.answer : '').trim(),
          explanation: (typeof body.explanation === 'string' ? body.explanation : '').trim(),
          confidence:
            typeof body.confidence === 'number' && Number.isFinite(body.confidence)
              ? Math.max(0, Math.min(1, body.confidence))
              : 0.5,
          ambiguity: typeof body.ambiguity === 'string' ? body.ambiguity.trim() : '',
          isIncomplete: Boolean(body.isIncomplete),
          ...(body.verification ? { verification: body.verification } : {}),
          ...(rawItems && rawItems.length >= 2 ? { items: rawItems } : {}),
          ...(resolvedProvider ? { provider: resolvedProvider } : {}),
          ...(resolvedRoutingTier ? { routingTier: resolvedRoutingTier } : {}),
          ...(resolvedApiKeyId ? { apiKeyId: resolvedApiKeyId } : {}),
          ...(resolvedApiKeyLabel ? { apiKeyLabel: resolvedApiKeyLabel } : {}),
          ...(resolvedModelUsed ? { modelUsed: resolvedModelUsed } : {}),
          ...(resolvedUsage ? { usage: resolvedUsage } : {}),
        };

        const fingerprint = data.hasQuestion
          ? computeContentFingerprint(data.question, data.options)
          : '';

        devLog('api-analyze-success', {
          durationMs,
          hasQuestion: data.hasQuestion,
          confidence: data.confidence,
          isIncomplete: data.isIncomplete,
          apiKeyLabel: data.apiKeyLabel ?? null,
          modelUsed: data.modelUsed ?? null,
        });

        return {
          data,
          durationMs,
          fingerprint,
        };
      }

      throw new PracticeApiError(
        'Failed to complete analysis after bounded retries.',
        'API_ERROR'
      );
    } catch (err: unknown) {
      const elapsedMs = Math.round(performance.now() - start);
      if (controller.signal.aborted || isAbortError(err)) {
        if (!timedOutLocally) {
          throw new DOMException('Aborted', 'AbortError');
        }
        if (shouldLogClientWarn(options.fetchImpl)) {
          console.warn('[practiceClient] analyze_error', {
            code: 'TIMEOUT',
            status: 408,
            durationMs: elapsedMs,
            timeoutLocation: 'client_timeout' satisfies TimeoutLocation,
            detail: 'Client request timeout exceeded while waiting for /api/practice/analyze.',
          });
        }
        throw new PracticeApiError('Analysis request timed out. Please retry.', 'TIMEOUT');
      }
      if (err instanceof PracticeApiError) {
        devWarn('api-analyze-error', { code: err.code, status: err.status, durationMs: elapsedMs });
        throw err;
      }
      const msg = err instanceof Error ? err.message : 'Failed to reach the analysis service.';
      if (shouldLogClientWarn(options.fetchImpl)) {
        console.warn('[practiceClient] analyze_error', {
          code: 'API_ERROR',
          durationMs: elapsedMs,
          timeoutLocation: 'none' satisfies TimeoutLocation,
          detail: msg.slice(0, 160),
        });
      }
      throw new PracticeApiError(msg, 'API_ERROR');
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const sharedPromise = run().finally(() => {
    if (inFlightRequests.get(dedupKey) === entry) {
      inFlightRequests.delete(dedupKey);
    }
  });

  const entry: InFlightEntry = {
    controller,
    subscribers: 0,
    startedAtMs: Date.now(),
    maxAgeMs: timeoutMs + 5_000,
    promise: sharedPromise,
  };
  inFlightRequests.set(dedupKey, entry);

  return awaitEntryWithCallerSignal(dedupKey, entry, options.signal);
}

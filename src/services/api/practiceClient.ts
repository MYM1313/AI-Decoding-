import type { AnalyzeResponse } from '../../types/study';
import { computeContentFingerprint } from '../../utils/mcqParser';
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
  | 'QUOTA_EXCEEDED'
  | 'TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'API_ERROR';

export class PracticeApiError extends Error {
  readonly code: PracticeApiErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    code: PracticeApiErrorCode,
    status?: number,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'PracticeApiError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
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

export async function checkApiHealth(): Promise<{
  ok: boolean;
  aiConfigured: boolean;
  model: string;
}> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) {
      return { ok: false, aiConfigured: false, model: 'unknown' };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      aiConfigured?: boolean;
      model?: string;
    };
    return {
      ok: Boolean(data.ok),
      aiConfigured: Boolean(data.aiConfigured),
      model: typeof data.model === 'string' ? data.model : 'unknown',
    };
  } catch {
    return { ok: false, aiConfigured: false, model: 'offline' };
  }
}

export async function analyzePracticeQuestionRequest(
  payload: AnalyzePayload,
  options: AnalyzeRequestOptions = {}
): Promise<AnalyzeClientResult> {
  if (options.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const canonicalTextFingerprint =
    payload.question && payload.question.trim().length >= 6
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
  if (existing && !existing.controller.signal.aborted) {
    return awaitEntryWithCallerSignal(dedupKey, existing, options.signal);
  }

  const controller = new AbortController();
  const fetchFn = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl ?? defaultSleep;
  const rand = options.jitterRandom ?? Math.random;
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS);
  const maxAttempts = Math.max(1, Math.min(3, options.maxAttempts ?? 2));
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 350);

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

        const elapsedMs = Math.round(performance.now() - start);

        if (!response.ok) {
          const backendCode = body?.code;

          if (
            response.status === 504 ||
            backendCode === 'TIMEOUT'
          ) {
            const timeoutErr = new PracticeApiError(
              body?.error || 'Analysis request timed out. Please retry.',
              'TIMEOUT',
              response.status,
              retryAfterMs
            );
            if (shouldLogClientWarn(options.fetchImpl)) {
              console.warn('[practiceClient] analyze_error', {
                code: timeoutErr.code,
                status: response.status,
                attempt,
                durationMs: elapsedMs,
                timeoutLocation: 'backend_or_provider_timeout' satisfies TimeoutLocation,
                detail: timeoutErr.message,
              });
            }
            throw timeoutErr;
          }

          if (
            response.status === 429 ||
            backendCode === 'RESOURCE_EXHAUSTED' ||
            backendCode === 'RATE_LIMITED'
          ) {
            const quotaErr = new PracticeApiError(
              body?.error || 'AI usage quota or rate limit exceeded. Wait briefly before retrying.',
              'QUOTA_EXCEEDED',
              response.status,
              retryAfterMs
            );
            if (shouldLogClientWarn(options.fetchImpl)) {
              console.warn('[practiceClient] analyze_error', {
                code: quotaErr.code,
                status: response.status,
                attempt,
                durationMs: elapsedMs,
                timeoutLocation: 'none' satisfies TimeoutLocation,
                detail: quotaErr.message,
              });
            }
            throw quotaErr;
          }

          const apiErr = new PracticeApiError(
            body?.error || `Analysis failed with HTTP ${response.status}.`,
            'API_ERROR',
            response.status,
            retryAfterMs
          );
          if (shouldLogClientWarn(options.fetchImpl)) {
            console.warn('[practiceClient] analyze_error', {
              code: backendCode || apiErr.code,
              status: response.status,
              attempt,
              durationMs: elapsedMs,
              timeoutLocation: 'none' satisfies TimeoutLocation,
              detail: apiErr.message.slice(0, 180),
            });
          }

          // Only retry non-backend-handled transient gateway errors (502/503 without a backend error code).
          // Auth failures (401/403), invalid requests (400/404/422), 429, 504, and backend-handled AI_UPSTREAM_ERROR are NOT retried here.
          const isTransientGatewayHiccup =
            (response.status === 502 || response.status === 503) && !backendCode;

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
            typeof body.explanation !== 'string' ||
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
        };

        const fingerprint = data.hasQuestion
          ? computeContentFingerprint(data.question, data.options)
          : '';

        devLog('api-analyze-success', {
          durationMs,
          hasQuestion: data.hasQuestion,
          confidence: data.confidence,
          isIncomplete: data.isIncomplete,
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
    promise: sharedPromise,
  };
  inFlightRequests.set(dedupKey, entry);

  return awaitEntryWithCallerSignal(dedupKey, entry, options.signal);
}

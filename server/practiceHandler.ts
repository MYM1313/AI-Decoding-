import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  analyzePracticeQuestion,
  getNvidiaConfig,
  isNvidiaConfigured,
  NvidiaServiceError,
  type AnalyzeResponsePayload,
} from './nvidiaService.ts';
import {
  createSlidingWindowLimiter,
  extractClientIpFromHeaders,
} from './rateLimit.ts';
import {
  defaultPracticeRequestLock,
  type PracticeRequestLockManager,
} from './requestLock.ts';

export const MAX_QUESTION_CHARS = 4000;
export const MAX_OPTIONS = 10;
export const MAX_OPTION_CHARS = 500;
export const MAX_IMAGE_BASE64_CHARS = 3_000_000; // ~2.2 MB decoded JPEG/PNG
export const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB (within Vercel 4.5 MB limit)

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const checkPracticeRateLimit = createSlidingWindowLimiter({ windowMs: 60_000, maxRequests: 40 });

export interface HandlerOutcome {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown> | AnalyzeResponsePayload;
}

export function setStandardApiHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cache-Control', 'no-store');
}

export function sendJsonResponse(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  setStandardApiHeaders(res);
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export function getHealthPayload(): {
  ok: true;
  aiConfigured: boolean;
  model: string;
} {
  const aiConfigured = isNvidiaConfigured();
  let model = 'unknown';
  try {
    model = getNvidiaConfig().model;
  } catch {
    // Keep health endpoint non-throwing even if optional URL overrides are malformed
  }
  return {
    ok: true,
    aiConfigured,
    model,
  };
}

export async function readJsonBodyFromNodeRequest(
  req: IncomingMessage & { body?: unknown }
): Promise<
  | { ok: true; body: unknown }
  | { ok: false; status: number; error: string; code: string }
> {
  const contentLengthHeader = req.headers['content-length'];
  const contentLength =
    typeof contentLengthHeader === 'string' ? Number(contentLengthHeader) : NaN;
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'Request payload exceeds the 4 MB limit.',
      code: 'PAYLOAD_TOO_LARGE',
    };
  }

  // Vercel's Node runtime may expose req.body via a lazy getter that throws on invalid JSON.
  try {
    if ('body' in req && req.body !== undefined) {
      if (typeof req.body === 'string') {
        return { ok: true, body: req.body.trim() ? JSON.parse(req.body) : {} };
      }
      if (Buffer.isBuffer(req.body)) {
        const text = req.body.toString('utf8').trim();
        return { ok: true, body: text ? JSON.parse(text) : {} };
      }
      return { ok: true, body: req.body };
    }
  } catch {
    return {
      ok: false,
      status: 400,
      error: 'Malformed JSON request body.',
      code: 'INVALID_JSON_BODY',
    };
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        resolve({
          ok: false,
          status: 413,
          error: 'Request payload exceeds the 4 MB limit.',
          code: 'PAYLOAD_TOO_LARGE',
        });
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({ ok: true, body: {} });
        return;
      }
      try {
        resolve({ ok: true, body: JSON.parse(raw) });
      } catch {
        resolve({
          ok: false,
          status: 400,
          error: 'Malformed JSON request body.',
          code: 'INVALID_JSON_BODY',
        });
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        status: 400,
        error: 'Unable to read request body.',
        code: 'BAD_REQUEST',
      });
    });
  });
}

export interface AnalyzeHandlerExecutionOptions {
  analyzerFn?: typeof analyzePracticeQuestion;
  lockManager?: PracticeRequestLockManager;
}

export async function executeAnalyzePracticeRequest(
  rawBody: unknown,
  clientIp?: string,
  signal?: AbortSignal,
  executionOptions?: AnalyzeHandlerExecutionOptions
): Promise<HandlerOutcome> {
  if (clientIp) {
    const limit = checkPracticeRateLimit(clientIp);
    if (!limit.allowed) {
      const retryAfterSec = limit.retryAfterSec ?? 1;
      return {
        status: 429,
        headers: { 'Retry-After': String(retryAfterSec) },
        body: {
          error: `Too many requests. Please wait ${retryAfterSec} seconds before trying again.`,
          code: 'RATE_LIMITED',
        },
      };
    }
  }

  const start = performance.now();
  const body = rawBody as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      status: 400,
      body: { error: 'Invalid JSON request body.', code: 'BAD_REQUEST' },
    };
  }

  const rawImageBase64 =
    typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  const rawMimeType =
    typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : 'image/jpeg';
  const question = typeof body.question === 'string' ? body.question.trim() : '';

  if (rawImageBase64) {
    if (!ALLOWED_MIME_TYPES.has(rawMimeType)) {
      return {
        status: 400,
        body: {
          error: 'Unsupported image mimeType. Expected image/jpeg, image/png, or image/webp.',
          code: 'INVALID_MIME_TYPE',
        },
      };
    }
    if (rawImageBase64.length > MAX_IMAGE_BASE64_CHARS) {
      return {
        status: 400,
        body: {
          error: 'Captured frame image exceeds maximum allowed size.',
          code: 'IMAGE_TOO_LARGE',
        },
      };
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(rawImageBase64)) {
      return {
        status: 400,
        body: {
          error: 'Invalid base64 image payload.',
          code: 'INVALID_IMAGE_DATA',
        },
      };
    }
  } else {
    if (!question || question.length < 6) {
      return {
        status: 400,
        body: {
          error:
            'Please provide a captured image or a practice question with at least 6 characters.',
          code: 'INVALID_QUESTION',
        },
      };
    }
    if (question.length > MAX_QUESTION_CHARS) {
      return {
        status: 400,
        body: {
          error: `Question exceeds maximum length of ${MAX_QUESTION_CHARS} characters.`,
          code: 'QUESTION_TOO_LONG',
        },
      };
    }
  }

  const rawOptions = body.options ?? body.choices;
  let options: string[] = [];
  if (rawOptions !== undefined) {
    if (!Array.isArray(rawOptions)) {
      return {
        status: 400,
        body: {
          error: 'Options must be an array of strings.',
          code: 'INVALID_OPTIONS',
        },
      };
    }
    options = rawOptions
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().slice(0, MAX_OPTION_CHARS))
      .filter((item) => item.length > 0)
      .slice(0, MAX_OPTIONS);
  }

  const rawRecognized =
    typeof body.recognizedText === 'string'
      ? body.recognizedText.trim().slice(0, MAX_QUESTION_CHARS)
      : undefined;

  const rawOcrConfidence =
    typeof body.ocrConfidence === 'number' && Number.isFinite(body.ocrConfidence)
      ? Math.max(0, Math.min(1, body.ocrConfidence))
      : undefined;

  const rawMaxTokens =
    typeof body.maxOutputTokens === 'number' && Number.isFinite(body.maxOutputTokens)
      ? Math.max(220, Math.min(1600, Math.round(body.maxOutputTokens)))
      : undefined;

  const clientFingerprint =
    typeof body.questionFingerprint === 'string'
      ? body.questionFingerprint.trim().slice(0, 80)
      : undefined;

  const analyzer = executionOptions?.analyzerFn ?? analyzePracticeQuestion;
  const lockManager = executionOptions?.lockManager ?? defaultPracticeRequestLock;

  try {
    const lockOutcome = await lockManager.runWithLock(
      {
        question: question || undefined,
        options,
        recognizedText: rawRecognized,
        ocrConfidence: rawOcrConfidence,
        imageBase64: rawImageBase64 || undefined,
        mimeType: rawImageBase64 ? rawMimeType : undefined,
        clientFingerprint,
      },
      (sharedSignal) =>
        analyzer(
          {
            question: question || undefined,
            options,
            recognizedText: rawRecognized,
            ocrConfidence: rawOcrConfidence,
            imageBase64: rawImageBase64 || undefined,
            mimeType: rawImageBase64
              ? (rawMimeType as 'image/jpeg' | 'image/png' | 'image/webp')
              : undefined,
            maxOutputTokens: rawMaxTokens,
          },
          { signal: sharedSignal }
        ),
      signal
    );

    const durationMs = Math.round(performance.now() - start);
    const headers: Record<string, string> = {
      'X-Processing-Duration-Ms': String(durationMs),
      'X-Request-Deduplicated': lockOutcome.deduplicated ? 'true' : 'false',
      'X-Request-Lock-Role': lockOutcome.lockRole,
    };
    if (lockOutcome.fingerprint) {
      headers['X-Question-Fingerprint'] = lockOutcome.fingerprint;
    }

    return {
      status: 200,
      headers,
      body: lockOutcome.result,
    };
  } catch (err: unknown) {
    const durationMs = Math.round(performance.now() - start);
    if (err instanceof NvidiaServiceError) {
      const headers: Record<string, string> = {
        'X-Processing-Duration-Ms': String(durationMs),
      };
      if (err.retryAfterSec) {
        headers['Retry-After'] = String(err.retryAfterSec);
      }
      const isTestContext =
        Boolean(executionOptions?.analyzerFn) ||
        Boolean(executionOptions?.lockManager) ||
        Boolean(process.env.NODE_TEST_CONTEXT) ||
        process.argv.includes('--test') ||
        process.execArgv.includes('--test');
      if (err.code !== 'CLIENT_CANCELLED' && !isTestContext) {
        const logPayload = {
          code: err.code,
          status: err.status,
          timeoutLocation: err.timeoutLocation ?? 'none',
          durationMs,
        };
        if (err.code === 'API_KEY_MISSING' || err.code === 'INVALID_CONFIG') {
          console.warn('[practiceHandler] request_error', logPayload);
        } else {
          console.info('[practiceHandler] handled_request_error', logPayload);
        }
      }
      return {
        status: err.status,
        headers,
        body: {
          error: err.message,
          code: err.code,
        },
      };
    }

    const codedErr = err as { code?: string; status?: number; message?: string };
    if (codedErr?.code === 'CLIENT_CANCELLED') {
      return {
        status: codedErr.status ?? 499,
        headers: { 'X-Processing-Duration-Ms': String(durationMs) },
        body: {
          error: codedErr.message || 'Request cancelled by client.',
          code: 'CLIENT_CANCELLED',
        },
      };
    }

    console.error('[practiceHandler] unexpected_error', {
      message: err instanceof Error ? err.message : 'unknown',
      durationMs,
    });
    return {
      status: 500,
      headers: { 'X-Processing-Duration-Ms': String(durationMs) },
      body: {
        error: 'Unexpected server error while analyzing practice question.',
        code: 'INTERNAL_ERROR',
      },
    };
  }
}

export function getClientIpForNodeRequest(
  req: IncomingMessage & { socket?: { remoteAddress?: string } }
): string {
  return extractClientIpFromHeaders(req.headers, req.socket?.remoteAddress);
}

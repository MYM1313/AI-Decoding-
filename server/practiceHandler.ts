import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  analyzePracticeQuestion,
  getNaraRouterConfig,
  isNaraRouterConfigured,
  NaraRouterServiceError,
  testNaraRouterGateway,
  verifyNaraRouterKeys,
  type AnalyzeResponsePayload,
} from './naraRouterService.ts';
import { globalNaraRouterLimiter } from './naraRouterLimiter.ts';
import { globalNaraRouterKeyPool } from './naraRouterPool.ts';
import {
  defaultPracticeRequestLock,
  type PracticeRequestLockManager,
} from './requestLock.ts';
import { extractClientIpFromHeaders } from './rateLimit.ts';
import {
  inspectDecodedImageDimensions,
  validatePracticeTextSubmission,
} from '../src/utils/questionValidation.ts';

export const MAX_QUESTION_CHARS = 4000;
export const MAX_OPTIONS = 10;
export const MAX_OPTION_CHARS = 500;
export const MAX_IMAGE_BASE64_CHARS = 3_000_000; // ~2.2 MB decoded JPEG/PNG
export const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB (within Vercel 4.5 MB limit)

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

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
  provider: 'nararouter';
  aiConfigured: boolean;
  model: string;
  fallbackModel: string | null;
  activeKeyLabel: string | null;
  rpmUsed: number;
  rpmLimit: number;
} {
  const aiConfigured = isNaraRouterConfigured();
  const limiterSnap = globalNaraRouterLimiter.getSnapshot();
  const poolSnap = globalNaraRouterKeyPool.getPublicSnapshot();
  let model = 'unknown';
  let fallbackModel: string | null = null;
  try {
    const cfg = getNaraRouterConfig();
    model = cfg.model;
    fallbackModel = cfg.fallbackModel ?? null;
  } catch {
    // Keep health endpoint non-throwing even if URL overrides are malformed
  }
  return {
    ok: true,
    provider: 'nararouter',
    aiConfigured,
    model,
    fallbackModel,
    activeKeyLabel: poolSnap.activeKeyLabel,
    rpmUsed: limiterSnap.requestsInWindow,
    rpmLimit: limiterSnap.maxRequestsPerMinute,
  };
}

export function getNaraRouterStatusPayload() {
  const poolSnap = globalNaraRouterKeyPool.getPublicSnapshot();
  const limiterSnap = globalNaraRouterLimiter.getSnapshot();
  const lockStats = defaultPracticeRequestLock.getStats();

  let baseUrl = 'https://router.bynara.id/v1';
  let primaryModel = 'glm-5.3-flash-free';
  let visionModel = 'glm-5.3-flash-free';
  let fastModel: string | null = 'glm-5.3-flash-free';
  let reasoningModel: string | null = 'glm-5.3-flash-free';
  let fallbackModel: string | null = 'mistral-medium-free';
  let timeoutMs = 26000;
  let configValid = true;
  try {
    const cfg = getNaraRouterConfig();
    baseUrl = cfg.baseUrl;
    primaryModel = cfg.model;
    visionModel = cfg.visionModel;
    fastModel = cfg.fastModel ?? cfg.model;
    reasoningModel = cfg.reasoningModel ?? cfg.model;
    fallbackModel = cfg.fallbackModel ?? null;
    timeoutMs = cfg.timeoutMs;
  } catch {
    configValid = false;
  }

  let connectionStatus: 'connected' | 'unconfigured' | 'degraded' | 'quota_exhausted' | 'error';
  if (!configValid) {
    connectionStatus = 'error';
  } else if (poolSnap.configuredCount === 0) {
    connectionStatus = 'unconfigured';
  } else if (poolSnap.allKeysExhausted) {
    connectionStatus = 'quota_exhausted';
  } else if (!poolSnap.activeKeyId) {
    connectionStatus = 'error';
  } else if (
    poolSnap.lastError &&
    poolSnap.lastSuccessAt &&
    new Date(poolSnap.lastError.timestamp).getTime() >
      new Date(poolSnap.lastSuccessAt).getTime()
  ) {
    connectionStatus = 'degraded';
  } else {
    connectionStatus = 'connected';
  }

  return {
    provider: 'nararouter' as const,
    connectionStatus,
    configValid,
    baseUrl,
    models: {
      primary: primaryModel,
      vision: visionModel,
      fast: fastModel,
      reasoning: reasoningModel,
      fallback: fallbackModel,
    },
    timeoutMs,
    rateLimit: {
      requestsInWindow: limiterSnap.requestsInWindow,
      maxRequestsPerMinute: limiterSnap.maxRequestsPerMinute,
      remainingInWindow: limiterSnap.remainingInWindow,
      queueDepth: limiterSnap.queueDepth,
      maxQueueSize: limiterSnap.maxQueueSize,
      nextSlotAvailableInMs: limiterSnap.nextSlotAvailableInMs,
      totalAllowed: limiterSnap.totalAllowed,
      totalQueued: limiterSnap.totalQueued,
      totalRejected: limiterSnap.totalRejected,
    },
    deduplication: {
      executions: lockStats.executions,
      cacheHits: lockStats.cacheHits,
      coalescedHits: lockStats.coalescedHits,
      inFlightCount: lockStats.inFlightCount,
      completedCount: lockStats.completedCount,
    },
    credentials: {
      configuredCount: poolSnap.configuredCount,
      activeKeyId: poolSnap.activeKeyId,
      activeKeyLabel: poolSnap.activeKeyLabel,
      allKeysExhausted: poolSnap.allKeysExhausted,
      keys: poolSnap.keys,
    },
    usage: {
      totalRequests: poolSnap.totalRequests,
      totalSuccesses: poolSnap.totalSuccesses,
      totalPromptTokens: poolSnap.totalPromptTokens,
      totalCompletionTokens: poolSnap.totalCompletionTokens,
      totalTokens: poolSnap.totalTokens,
      usageAvailableFromProvider: poolSnap.usageAvailableFromProvider,
      providerQuota: poolSnap.providerQuota,
    },
    lastSuccess: poolSnap.lastSuccessAt
      ? {
          timestamp: poolSnap.lastSuccessAt,
          apiKeyId: poolSnap.lastSuccessApiKeyId,
          apiKeyLabel: poolSnap.lastSuccessApiKeyLabel,
          model: poolSnap.lastSuccessModel,
        }
      : null,
    lastError: poolSnap.lastError,
    recentErrors: poolSnap.recentErrors,
    serverScopeNote:
      'Rate limit (30 RPM) is enforced centrally across all browser tabs and users connected to this server instance.',
  };
}

export async function executeNaraRouterGatewayTest(): Promise<HandlerOutcome> {
  const result = await testNaraRouterGateway();
  return {
    status: result.reachable ? 200 : 503,
    body: {
      ...result,
      checkedAt: new Date().toISOString(),
    },
  };
}

export function executeResetNaraRouterQuota(rawBody: unknown): HandlerOutcome {
  const body = (rawBody ?? {}) as Record<string, unknown>;
  const keyId =
    typeof body.keyId === 'string' && /^api-[1-4]$/.test(body.keyId.trim())
      ? body.keyId.trim()
      : undefined;
  const resetCount = globalNaraRouterKeyPool.resetExhaustedStatus(keyId);
  return {
    status: 200,
    body: {
      ok: true,
      resetCount,
      status: getNaraRouterStatusPayload(),
    },
  };
}

export async function executeVerifyNaraRouterKeys(): Promise<HandlerOutcome> {
  const result = await verifyNaraRouterKeys();
  return {
    status: 200,
    body: result,
  };
}

export function executeRotateNaraRouterKey(rawBody: unknown): HandlerOutcome {
  const body = (rawBody ?? {}) as Record<string, unknown>;
  const targetKeyId =
    typeof body.keyId === 'string' && /^api-[1-4]$/.test(body.keyId.trim())
      ? body.keyId.trim()
      : undefined;
  const rotated = globalNaraRouterKeyPool.rotateActiveKey(targetKeyId);
  if (!rotated) {
    return {
      status: 400,
      body: {
        ok: false,
        error: targetKeyId
          ? `Key ${targetKeyId} is not configured or unavailable for rotation.`
          : 'No alternate configured key is available for rotation.',
      },
    };
  }
  return {
    status: 200,
    body: {
      ok: true,
      activeKeyId: rotated.id,
      activeKeyLabel: rotated.shortLabel,
      status: getNaraRouterStatusPayload(),
    },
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
  _clientIp?: string,
  signal?: AbortSignal,
  executionOptions?: AnalyzeHandlerExecutionOptions
): Promise<HandlerOutcome> {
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
          code: 'UNSUPPORTED_IMAGE',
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
          code: 'UNSUPPORTED_IMAGE',
        },
      };
    }
    const dimCheck = inspectDecodedImageDimensions(rawImageBase64, rawMimeType);
    if (!dimCheck.valid) {
      return {
        status: 400,
        body: {
          error: dimCheck.reason || 'Image does not contain a readable practice question.',
          code: 'BAD_REQUEST',
        },
      };
    }
  } else {
    if (!question || question.length < 4) {
      return {
        status: 400,
        body: {
          error:
            'Please provide a captured image or a readable practice question.',
          code: 'BAD_REQUEST',
        },
      };
    }
    if (question.length > MAX_QUESTION_CHARS) {
      return {
        status: 400,
        body: {
          error: `Question exceeds maximum length of ${MAX_QUESTION_CHARS} characters.`,
          code: 'BAD_REQUEST',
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
          code: 'BAD_REQUEST',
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

  if (!rawImageBase64) {
    const textValidation = validatePracticeTextSubmission({
      question,
      options,
      recognizedText: rawRecognized,
    });
    if (!textValidation.valid) {
      return {
        status: 400,
        body: {
          error: textValidation.reason,
          code: 'BAD_REQUEST',
        },
      };
    }
  }

  const rawOcrConfidence =
    typeof body.ocrConfidence === 'number' && Number.isFinite(body.ocrConfidence)
      ? Math.max(0, Math.min(1, body.ocrConfidence))
      : undefined;

  const rawMaxTokens =
    typeof body.maxOutputTokens === 'number' && Number.isFinite(body.maxOutputTokens)
      ? Math.max(96, Math.min(1600, Math.round(body.maxOutputTokens)))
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
    const limiterSnap = globalNaraRouterLimiter.getSnapshot();
    const headers: Record<string, string> = {
      'X-Processing-Duration-Ms': String(durationMs),
      'X-Request-Deduplicated': lockOutcome.deduplicated ? 'true' : 'false',
      'X-Request-Lock-Role': lockOutcome.lockRole,
      'X-Rpm-Used': String(limiterSnap.requestsInWindow),
      'X-Rpm-Limit': String(limiterSnap.maxRequestsPerMinute),
    };
    if (lockOutcome.fingerprint) {
      headers['X-Question-Fingerprint'] = lockOutcome.fingerprint;
    }
    if (lockOutcome.result.apiKeyId) {
      headers['X-Api-Key-Id'] = lockOutcome.result.apiKeyId;
    }
    if (lockOutcome.result.apiKeyLabel) {
      headers['X-Api-Key-Label'] = lockOutcome.result.apiKeyLabel;
    }
    if (lockOutcome.result.modelUsed) {
      headers['X-Model-Used'] = lockOutcome.result.modelUsed;
    }
    if (lockOutcome.result.routingTier) {
      headers['X-Routing-Tier'] = lockOutcome.result.routingTier;
    }
    if (lockOutcome.result.usage?.totalTokens !== undefined) {
      headers['X-Tokens-Used'] = String(lockOutcome.result.usage.totalTokens);
    }

    return {
      status: 200,
      headers,
      body: lockOutcome.result,
    };
  } catch (err: unknown) {
    const durationMs = Math.round(performance.now() - start);
    const limiterSnap = globalNaraRouterLimiter.getSnapshot();
    if (err instanceof NaraRouterServiceError) {
      const headers: Record<string, string> = {
        'X-Processing-Duration-Ms': String(durationMs),
        'X-Rpm-Used': String(limiterSnap.requestsInWindow),
        'X-Rpm-Limit': String(limiterSnap.maxRequestsPerMinute),
      };
      if (err.retryAfterSec) {
        headers['Retry-After'] = String(err.retryAfterSec);
      }
      if (err.apiKeyId) {
        headers['X-Api-Key-Id'] = err.apiKeyId;
      }
      if (err.apiKeyLabel) {
        headers['X-Api-Key-Label'] = err.apiKeyLabel;
      }
      const isTestContext =
        Boolean(executionOptions?.analyzerFn) ||
        Boolean(executionOptions?.lockManager) ||
        Boolean(process.env.NODE_TEST_CONTEXT) ||
        process.argv.includes('--test') ||
        process.execArgv.includes('--test');
      if (err.code !== 'CLIENT_CANCELLED' && !isTestContext) {
        console.info('[practiceHandler] handled_request_error', {
          code: err.code,
          status: err.status,
          apiKeyId: err.apiKeyId ?? null,
          model: err.modelUsed ?? null,
          durationMs,
        });
      }
      return {
        status: err.status,
        headers,
        body: {
          error: err.message,
          code: err.code,
          ...(err.apiKeyId ? { apiKeyId: err.apiKeyId } : {}),
          ...(err.apiKeyLabel ? { apiKeyLabel: err.apiKeyLabel } : {}),
          ...(err.modelUsed ? { modelUsed: err.modelUsed } : {}),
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

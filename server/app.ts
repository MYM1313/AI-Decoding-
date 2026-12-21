import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import {
  executeAnalyzePracticeRequest,
  executeNaraRouterGatewayTest,
  executeResetNaraRouterQuota,
  executeRotateNaraRouterKey,
  executeVerifyNaraRouterKeys,
  getHealthPayload,
  getNaraRouterStatusPayload,
} from './practiceHandler.ts';

function isSameOriginMutation(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    // Allow direct server/same-origin requests that omit Origin (e.g., curl or same-origin tools)
    return true;
  }
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host === host;
  } catch {
    return false;
  }
}

export function createApiRouter() {
  const router = express.Router();

  router.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/health', (_req: Request, res: Response) => {
    res.json(getHealthPayload());
  });

  router.all('/health', (req: Request, res: Response) => {
    res.setHeader('Allow', 'GET');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    res.status(405).json({
      error: 'Method not allowed. Use GET.',
      code: 'METHOD_NOT_ALLOWED',
    });
  });

  router.get('/nararouter/status', (_req: Request, res: Response) => {
    res.json(getNaraRouterStatusPayload());
  });

  router.post('/nararouter/test', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-origin request rejected.', code: 'FORBIDDEN' });
      return;
    }
    const outcome = await executeNaraRouterGatewayTest();
    res.status(outcome.status).json(outcome.body);
  });

  router.post('/nararouter/reset-quota', (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-origin request rejected.', code: 'FORBIDDEN' });
      return;
    }
    const outcome = executeResetNaraRouterQuota(req.body);
    res.status(outcome.status).json(outcome.body);
  });

  router.post('/nararouter/verify-keys', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-origin request rejected.', code: 'FORBIDDEN' });
      return;
    }
    const outcome = await executeVerifyNaraRouterKeys();
    res.status(outcome.status).json(outcome.body);
  });

  router.post('/nararouter/rotate', (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-origin request rejected.', code: 'FORBIDDEN' });
      return;
    }
    const outcome = executeRotateNaraRouterKey(req.body);
    res.status(outcome.status).json(outcome.body);
  });

  // Note: /practice/analyze uses the centralized global 30-RPM rolling 60-second
  // queue/limiter inside naraRouterService so ALL browser tabs and users share the
  // strict 30 RPM upstream limit, and cache hits / coalesced duplicates cost 0 RPM slots.
  router.post('/practice/analyze', async (req: Request, res: Response) => {
    const abortController = new AbortController();
    const onResClose = () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    res.on('close', onResClose);

    try {
      const outcome = await executeAnalyzePracticeRequest(
        req.body,
        undefined,
        abortController.signal
      );
      if (res.writableEnded || res.destroyed) {
        return;
      }
      if (outcome.headers) {
        for (const [key, value] of Object.entries(outcome.headers)) {
          res.setHeader(key, value);
        }
      }
      res.status(outcome.status).json(outcome.body);
    } finally {
      res.off('close', onResClose);
    }
  });

  router.all('/practice/analyze', (req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    res.status(405).json({
      error: 'Method not allowed. Use POST.',
      code: 'METHOD_NOT_ALLOWED',
    });
  });

  router.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: 'API endpoint not found.',
      code: 'NOT_FOUND',
    });
  });

  return router;
}

export function createExpressApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '4mb' }));
  app.use('/api', createApiRouter());

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const typedErr = err as { type?: string; status?: number; statusCode?: number };
    const status = typedErr?.status ?? typedErr?.statusCode;

    if (typedErr?.type === 'entity.too.large' || status === 413) {
      res.status(413).json({
        error: 'Request payload exceeds the 4 MB limit.',
        code: 'PAYLOAD_TOO_LARGE',
      });
      return;
    }

    if (err instanceof SyntaxError || typedErr?.type === 'entity.parse.failed' || status === 400) {
      res.status(400).json({
        error: 'Malformed JSON request body.',
        code: 'INVALID_JSON_BODY',
      });
      return;
    }

    console.error('Unhandled server error:', err);
    res.status(500).json({
      error: 'Internal server error.',
      code: 'INTERNAL_ERROR',
    });
  });

  return app;
}

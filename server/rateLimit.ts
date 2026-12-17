import type { Request, Response, NextFunction } from 'express';

interface RateWindow {
  timestamps: number[];
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSec?: number;
}

export function createSlidingWindowLimiter(options: { windowMs: number; maxRequests: number }) {
  const store = new Map<string, RateWindow>();

  return function checkRateLimit(clientKey: string): RateLimitCheckResult {
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const entry = store.get(clientKey) ?? { timestamps: [] };
    entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);

    if (entry.timestamps.length >= options.maxRequests) {
      const oldest = entry.timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }

    entry.timestamps.push(now);
    store.set(clientKey, entry);

    // Opportunistic cleanup so memory stays bounded
    if (store.size > 1000) {
      for (const [key, val] of store.entries()) {
        if (val.timestamps.every((ts) => ts <= cutoff)) {
          store.delete(key);
        }
      }
    }

    return { allowed: true };
  };
}

export function extractClientIpFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  fallbackIp?: string | null
): string {
  const forwardedFor = headers['x-forwarded-for'];
  const headerIp = Array.isArray(forwardedFor)
    ? forwardedFor[0]?.split(',')[0]?.trim()
    : typeof forwardedFor === 'string'
      ? forwardedFor.split(',')[0]?.trim()
      : undefined;

  return headerIp || fallbackIp || 'unknown';
}

export function createRateLimiter(options: { windowMs: number; maxRequests: number }) {
  const check = createSlidingWindowLimiter(options);

  return function rateLimitMiddleware(req: Request, res: Response, next: NextFunction): void {
    const clientIp = extractClientIpFromHeaders(
      req.headers,
      req.ip || req.socket.remoteAddress
    );
    const result = check(clientIp);
    if (!result.allowed) {
      const retryAfterSec = result.retryAfterSec ?? 1;
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Too many requests. Please wait ${retryAfterSec} seconds before trying again.`,
        code: 'RATE_LIMITED',
      });
      return;
    }

    next();
  };
}

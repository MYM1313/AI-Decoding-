export interface LimiterSnapshot {
  requestsInWindow: number;
  maxRequestsPerMinute: number;
  remainingInWindow: number;
  queueDepth: number;
  maxQueueSize: number;
  windowMs: number;
  nextSlotAvailableInMs: number;
  totalAllowed: number;
  totalQueued: number;
  totalRejected: number;
}

export interface LimiterAcquireOptions {
  signal?: AbortSignal;
  maxWaitMs?: number;
}

export class RateLimitExceededError extends Error {
  readonly status = 429;
  readonly code = 'RATE_LIMITED';
  readonly retryAfterSec: number;

  constructor(message: string, retryAfterSec: number) {
    super(message);
    this.name = 'RateLimitExceededError';
    this.retryAfterSec = Math.max(1, Math.ceil(retryAfterSec));
  }
}

interface QueuedWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  waitTimer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

export interface NaraRouterRateLimiterOptions {
  windowMs?: number;
  maxRequests?: number;
  maxQueueSize?: number;
  defaultMaxWaitMs?: number;
  nowMs?: () => number;
}

export const DEFAULT_NARAROUTER_RPM_LIMIT = 30;
export const DEFAULT_WINDOW_MS = 60_000;
export const DEFAULT_MAX_QUEUE_SIZE = 12;
export const DEFAULT_MAX_WAIT_MS = 12_000;

function makeCancelledError(): Error {
  const err = new Error('Request cancelled by client.');
  (err as Error & { code?: string; status?: number }).code = 'CLIENT_CANCELLED';
  (err as Error & { code?: string; status?: number }).status = 499;
  return err;
}

/**
 * Strict application-wide rolling 60-second rate limiter for NaraRouter.
 * Shared across all browser tabs, users, and upstream retries inside this server process.
 * Queues excess requests safely up to a bounded limit and rejects cleanly with HTTP 429
 * + Retry-After when the queue or wait budget is exceeded. Never crosses maxRequests.
 */
export class NaraRouterRateLimiter {
  private readonly windowMs: number;
  private maxRequests: number;
  private readonly maxQueueSize: number;
  private readonly defaultMaxWaitMs: number;
  private readonly nowMs: () => number;

  private timestamps: number[] = [];
  private queue: QueuedWaiter[] = [];
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  private totalAllowed = 0;
  private totalQueued = 0;
  private totalRejected = 0;

  constructor(options: NaraRouterRateLimiterOptions = {}) {
    this.windowMs = Math.max(100, options.windowMs ?? DEFAULT_WINDOW_MS);
    this.maxRequests = Math.max(1, Math.min(30, Math.round(options.maxRequests ?? DEFAULT_NARAROUTER_RPM_LIMIT)));
    this.maxQueueSize = Math.max(0, options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.defaultMaxWaitMs = Math.max(50, options.defaultMaxWaitMs ?? DEFAULT_MAX_WAIT_MS);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  setMaxRequests(limit: number): void {
    if (Number.isFinite(limit) && limit >= 1) {
      this.maxRequests = Math.max(1, Math.min(30, Math.round(limit)));
    }
  }

  getMaxRequests(): number {
    return this.maxRequests;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    if (this.timestamps.length === 0) return;
    let firstValid = 0;
    while (firstValid < this.timestamps.length && this.timestamps[firstValid] <= cutoff) {
      firstValid += 1;
    }
    if (firstValid > 0) {
      this.timestamps.splice(0, firstValid);
    }
  }

  private getNextSlotMs(now: number): number {
    this.prune(now);
    if (this.timestamps.length < this.maxRequests) {
      return 0;
    }
    const oldest = this.timestamps[0] ?? now;
    return Math.max(1, oldest + this.windowMs - now);
  }

  private cleanupWaiter(waiter: QueuedWaiter): void {
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.waitTimer) {
      clearTimeout(waiter.waitTimer);
      waiter.waitTimer = null;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }

  private scheduleDrain(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    if (this.queue.length === 0) return;

    const now = this.nowMs();
    this.prune(now);

    while (this.queue.length > 0 && this.timestamps.length < this.maxRequests) {
      const waiter = this.queue.shift()!;
      if (waiter.settled) continue;
      waiter.settled = true;
      this.cleanupWaiter(waiter);
      this.timestamps.push(now);
      this.totalAllowed += 1;
      waiter.resolve();
    }

    if (this.queue.length > 0) {
      const waitMs = Math.max(10, this.getNextSlotMs(now));
      this.drainTimer = setTimeout(() => {
        this.drainTimer = null;
        this.scheduleDrain();
      }, waitMs);
    }
  }

  /**
   * Reserves one upstream AI request slot inside the rolling 60-second window.
   * Never exceeds `maxRequests`. Safe under simultaneous concurrent callers.
   */
  async acquire(options: LimiterAcquireOptions = {}): Promise<{ waitedMs: number; queued: boolean }> {
    const startMs = this.nowMs();
    if (options.signal?.aborted) {
      throw makeCancelledError();
    }

    const now = this.nowMs();
    this.prune(now);

    if (this.queue.length === 0 && this.timestamps.length < this.maxRequests) {
      this.timestamps.push(now);
      this.totalAllowed += 1;
      return { waitedMs: 0, queued: false };
    }

    const nextSlotMs = this.getNextSlotMs(now);
    const retryAfterSec = Math.max(1, Math.ceil(nextSlotMs / 1000));
    const maxWaitMs = Math.max(0, options.maxWaitMs ?? this.defaultMaxWaitMs);

    if (this.maxQueueSize === 0 || this.queue.length >= this.maxQueueSize) {
      this.totalRejected += 1;
      throw new RateLimitExceededError(
        `Application AI rate limit reached (${this.maxRequests} requests/minute). Please wait ${retryAfterSec}s before retrying.`,
        retryAfterSec
      );
    }

    if (maxWaitMs === 0 || nextSlotMs > maxWaitMs) {
      this.totalRejected += 1;
      throw new RateLimitExceededError(
        `Application AI rate limit reached (${this.maxRequests} requests/minute). Next slot available in ~${retryAfterSec}s.`,
        retryAfterSec
      );
    }

    this.totalQueued += 1;

    await new Promise<void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        resolve,
        reject,
        timer: null,
        waitTimer: null,
        signal: options.signal,
        settled: false,
      };

      const removeFromQueue = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx !== -1) this.queue.splice(idx, 1);
        if (this.queue.length === 0 && this.drainTimer) {
          clearTimeout(this.drainTimer);
          this.drainTimer = null;
        }
      };

      waiter.onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.cleanupWaiter(waiter);
        removeFromQueue();
        reject(makeCancelledError());
      };

      if (options.signal) {
        options.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      waiter.waitTimer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.cleanupWaiter(waiter);
        removeFromQueue();
        const retrySec = Math.max(1, Math.ceil(this.getNextSlotMs(this.nowMs()) / 1000));
        this.totalRejected += 1;
        reject(
          new RateLimitExceededError(
            `Application AI rate limit reached (${this.maxRequests} requests/minute). Please wait ${retrySec}s before trying again.`,
            retrySec
          )
        );
      }, maxWaitMs);

      this.queue.push(waiter);
      this.scheduleDrain();
    });

    return { waitedMs: Math.max(0, this.nowMs() - startMs), queued: true };
  }

  getSnapshot(): LimiterSnapshot {
    const now = this.nowMs();
    this.prune(now);
    const inWindow = this.timestamps.length;
    return {
      requestsInWindow: inWindow,
      maxRequestsPerMinute: this.maxRequests,
      remainingInWindow: Math.max(0, this.maxRequests - inWindow),
      queueDepth: this.queue.length,
      maxQueueSize: this.maxQueueSize,
      windowMs: this.windowMs,
      nextSlotAvailableInMs: this.getNextSlotMs(now),
      totalAllowed: this.totalAllowed,
      totalQueued: this.totalQueued,
      totalRejected: this.totalRejected,
    };
  }

  reset(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    while (this.queue.length > 0) {
      const w = this.queue.shift()!;
      if (!w.settled) {
        w.settled = true;
        this.cleanupWaiter(w);
        w.reject(makeCancelledError());
      }
    }
    this.timestamps = [];
    this.totalAllowed = 0;
    this.totalQueued = 0;
    this.totalRejected = 0;
  }
}

export function resolveConfiguredRpmLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.NARAROUTER_RPM_LIMIT);
  if (Number.isFinite(raw) && raw >= 1) {
    // Enforce hard ceiling of 30 requests per minute as required
    return Math.max(1, Math.min(30, Math.round(raw)));
  }
  return DEFAULT_NARAROUTER_RPM_LIMIT;
}

export const globalNaraRouterLimiter = new NaraRouterRateLimiter({
  windowMs: DEFAULT_WINDOW_MS,
  maxRequests: resolveConfiguredRpmLimit(),
  maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
  defaultMaxWaitMs: DEFAULT_MAX_WAIT_MS,
});

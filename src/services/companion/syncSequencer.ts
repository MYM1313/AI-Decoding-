import type { ReceivedStudyContent } from '../../types/companion';

const SEQ_PREFIX = 'seq:';
const SEQUENCE_STORAGE_PREFIX = 'study_sync_seq_v1_';

const inMemorySeqBySession = new Map<string, number>();

export interface DecodedClientItemId {
  sequence: number | null;
  occurredAtMs: number | null;
  occurredAtIso: string | null;
  baseId: string;
}

/**
 * Generates a strictly monotonic numeric sequence scoped to a study session.
 * Uses max(previous + 1, nowMs * 1000) so ordering is monotonic even across
 * same-millisecond events, clock skew, or page refreshes.
 */
export function nextSyncSequence(sessionId: string, nowMs = Date.now()): number {
  const key = `${SEQUENCE_STORAGE_PREFIX}${sessionId}`;
  let persisted = inMemorySeqBySession.get(sessionId) ?? 0;

  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = Number(raw);
        if (Number.isSafeInteger(parsed) && parsed > persisted) {
          persisted = parsed;
        }
      }
    }
  } catch {
    // Ignore storage access errors
  }

  const timeFloor = Math.max(1, Math.floor(nowMs)) * 1000;
  const next = Math.max(persisted + 1, timeFloor);
  inMemorySeqBySession.set(sessionId, next);

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, String(next));
    }
  } catch {
    // Ignore storage quota errors
  }

  return next;
}

export function resetSyncSequenceForTesting(sessionId?: string): void {
  if (sessionId) {
    inMemorySeqBySession.delete(sessionId);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(`${SEQUENCE_STORAGE_PREFIX}${sessionId}`);
      }
    } catch {
      // Ignore
    }
    return;
  }
  inMemorySeqBySession.clear();
}

/**
 * Encodes monotonic sequence + occurrence timestamp into client_item_id
 * while keeping full compatibility with the existing Supabase table schema.
 */
export function encodeOrderedClientItemId(
  baseId: string,
  sequence: number,
  occurredAtIso?: string
): string {
  const cleanBase = stripSequencePrefix(baseId) || 'item';
  const parsedMs = occurredAtIso ? Date.parse(occurredAtIso) : NaN;
  const occurredAtMs = Number.isFinite(parsedMs) ? Math.max(0, Math.floor(parsedMs)) : Date.now();
  const seqToken = Math.max(0, Math.floor(sequence)).toString().padStart(16, '0');
  const timeToken = occurredAtMs.toString(36);
  return `${SEQ_PREFIX}${seqToken}:${timeToken}:${cleanBase}`;
}

export function stripSequencePrefix(clientItemId: string): string {
  return decodeOrderedClientItemId(clientItemId).baseId;
}

export function decodeOrderedClientItemId(clientItemId: string): DecodedClientItemId {
  const raw = (clientItemId || '').trim();
  if (!raw.startsWith(SEQ_PREFIX)) {
    return {
      sequence: null,
      occurredAtMs: null,
      occurredAtIso: null,
      baseId: raw,
    };
  }

  const rest = raw.slice(SEQ_PREFIX.length);
  const firstColon = rest.indexOf(':');
  const secondColon = firstColon !== -1 ? rest.indexOf(':', firstColon + 1) : -1;
  if (firstColon === -1 || secondColon === -1) {
    return {
      sequence: null,
      occurredAtMs: null,
      occurredAtIso: null,
      baseId: raw,
    };
  }

  const seqPart = rest.slice(0, firstColon);
  const timePart = rest.slice(firstColon + 1, secondColon);
  const baseId = rest.slice(secondColon + 1);

  const sequence = /^\d+$/.test(seqPart) ? Number(seqPart) : null;
  const parsedMs = /^[a-z0-9]+$/i.test(timePart) ? Number.parseInt(timePart, 36) : NaN;
  const occurredAtMs = Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : null;

  return {
    sequence: sequence !== null && Number.isSafeInteger(sequence) ? sequence : null,
    occurredAtMs,
    occurredAtIso: occurredAtMs !== null ? new Date(occurredAtMs).toISOString() : null,
    baseId: baseId || raw,
  };
}

export interface ChronologicalComparable {
  id: string;
  sequence?: number;
  occurredAt?: string;
  timestamp?: string;
  createdAt?: string;
  serverCreatedAt?: string;
  clientItemId?: string;
}

function parseEpochMs(value?: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function resolveSequenceAndTime(item: ChronologicalComparable): {
  sequence: number | null;
  primaryMs: number;
  serverMs: number;
} {
  const decoded = item.clientItemId ? decodeOrderedClientItemId(item.clientItemId) : null;
  const sequence =
    typeof item.sequence === 'number' && Number.isFinite(item.sequence)
      ? item.sequence
      : decoded?.sequence ?? null;

  const occurredMs =
    parseEpochMs(item.occurredAt) ??
    decoded?.occurredAtMs ??
    parseEpochMs(item.timestamp);

  const serverMs =
    parseEpochMs(item.serverCreatedAt) ??
    parseEpochMs(item.createdAt) ??
    occurredMs ??
    0;

  return {
    sequence,
    primaryMs: occurredMs ?? serverMs,
    serverMs,
  };
}

/**
 * Total deterministic chronological comparator (ascending: older < newer).
 */
export function compareStudyItemsChronologically(
  a: ChronologicalComparable,
  b: ChronologicalComparable
): number {
  const ra = resolveSequenceAndTime(a);
  const rb = resolveSequenceAndTime(b);

  if (ra.sequence !== null && rb.sequence !== null && ra.sequence !== rb.sequence) {
    return ra.sequence - rb.sequence;
  }

  if (ra.primaryMs !== rb.primaryMs) {
    return ra.primaryMs - rb.primaryMs;
  }

  if (ra.serverMs !== rb.serverMs) {
    return ra.serverMs - rb.serverMs;
  }

  if (ra.sequence !== null && rb.sequence === null) {
    return 1;
  }
  if (ra.sequence === null && rb.sequence !== null) {
    return -1;
  }

  return a.id.localeCompare(b.id);
}

function hasContentChanged(a: ReceivedStudyContent, b: ReceivedStudyContent): boolean {
  if (a.status !== b.status) return true;
  if (a.question.trim() !== b.question.trim()) return true;
  if ((a.answer ?? '').trim() !== (b.answer ?? '').trim()) return true;
  if ((a.correctOption ?? '').trim() !== (b.correctOption ?? '').trim()) return true;
  if ((a.explanation ?? '').trim() !== (b.explanation ?? '').trim()) return true;
  if ((a.confidence ?? null) !== (b.confidence ?? null)) return true;
  if (a.options.length !== b.options.length) return true;
  for (let i = 0; i < a.options.length; i += 1) {
    if (a.options[i] !== b.options[i]) return true;
  }
  return false;
}

/**
 * Determines whether an incoming Companion item should replace the currently
 * displayed item. Enforces strict chronological progress and deduplication.
 */
export function shouldAcceptIncomingContent(
  current: ReceivedStudyContent | null,
  incoming: ReceivedStudyContent
): boolean {
  if (!current) return true;

  const cmp = compareStudyItemsChronologically(current, incoming);
  if (cmp < 0) {
    // Incoming is strictly newer chronologically.
    // Still suppress exact duplicate consecutive idle alerts or identical active echoes
    // ONLY when they carry the same logical clientItemId without change.
    const curBase = stripSequencePrefix(current.clientItemId || current.id);
    const incBase = stripSequencePrefix(incoming.clientItemId || incoming.id);
    if (
      curBase &&
      incBase &&
      curBase === incBase &&
      current.id === incoming.id &&
      !hasContentChanged(current, incoming)
    ) {
      return false;
    }
    return true;
  }

  if (cmp > 0) {
    // Incoming is strictly older than what is already displayed — reject stale overwrite.
    return false;
  }

  // Same chronological slot / row ID (e.g., Supabase UPDATE on the same item)
  return hasContentChanged(current, incoming);
}

export interface QueuedSyncItem {
  sessionId: string;
  content: ReceivedStudyContent;
  sequence: number;
  silent: boolean;
  attempts: number;
  enqueuedAtMs: number;
  onSuccess?: () => void;
  onError?: (err: unknown) => void;
}

export interface SessionSyncQueueOptions {
  publishFn: (sessionId: string, content: ReceivedStudyContent) => Promise<unknown>;
  isOnlineFn?: () => boolean;
  isTerminalErrorFn?: (err: unknown) => boolean;
  maxQueueSize?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
}

const DEFAULT_MAX_QUEUE_SIZE = 50;

function defaultIsOnline(): boolean {
  return typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
}

function defaultIsTerminalError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const needsAuth = (err as { needsAuth?: unknown }).needsAuth;
  const migrationRequired = (err as { migrationRequired?: unknown }).migrationRequired;
  if (needsAuth || migrationRequired) return true;
  return (
    code === 'AUTH_REQUIRED' ||
    code === 'RLS_DENIED' ||
    code === 'MIGRATION_REQUIRED' ||
    code === 'INVALID_PAIRING_CODE'
  );
}

/**
 * Serialized FIFO transmission queue for Host -> Supabase companion sync.
 * Ensures items are transmitted in exact chronological order of occurrence,
 * buffers across transient network outages, and never interleaves concurrent writes.
 */
export class SessionSyncQueue {
  private readonly queue: QueuedSyncItem[] = [];
  private readonly publishFn: SessionSyncQueueOptions['publishFn'];
  private readonly isOnlineFn: () => boolean;
  private readonly isTerminalErrorFn: (err: unknown) => boolean;
  private readonly maxQueueSize: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly listeners = new Set<(pendingCount: number) => void>();

  private processing = false;
  private recheckNeeded = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private activeDrainPromise: Promise<void> | null = null;

  constructor(options: SessionSyncQueueOptions) {
    this.publishFn = options.publishFn;
    this.isOnlineFn = options.isOnlineFn ?? defaultIsOnline;
    this.isTerminalErrorFn = options.isTerminalErrorFn ?? defaultIsTerminalError;
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 1200;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 15000;
  }

  getPendingCount(sessionId?: string): number {
    if (!sessionId) return this.queue.length;
    return this.queue.filter((item) => item.sessionId === sessionId).length;
  }

  subscribePendingCount(listener: (pendingCount: number) => void): () => void {
    this.listeners.add(listener);
    listener(this.queue.length);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const count = this.queue.length;
    for (const listener of this.listeners) {
      try {
        listener(count);
      } catch {
        // Ignore listener errors
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  enqueue(params: {
    sessionId: string;
    content: ReceivedStudyContent;
    silent?: boolean;
    onSuccess?: () => void;
    onError?: (err: unknown) => void;
  }): number {
    const nowMs = Date.now();
    const sequence = nextSyncSequence(params.sessionId, nowMs);
    const occurredAt = params.content.occurredAt || params.content.timestamp || new Date(nowMs).toISOString();
    const baseId = stripSequencePrefix(params.content.clientItemId || params.content.id);
    const encodedClientId = encodeOrderedClientItemId(baseId, sequence, occurredAt);

    const sequencedContent: ReceivedStudyContent = {
      ...params.content,
      id: encodedClientId,
      clientItemId: baseId,
      sequence,
      occurredAt,
      timestamp: occurredAt,
    };

    // Coalesce identical consecutive idle visibility alerts waiting at the tail
    const tail = this.queue[this.queue.length - 1];
    if (
      tail &&
      tail.sessionId === params.sessionId &&
      tail.content.status === 'idle' &&
      sequencedContent.status === 'idle' &&
      tail.content.question === sequencedContent.question &&
      tail.content.answer === sequencedContent.answer
    ) {
      tail.content = sequencedContent;
      tail.sequence = sequence;
      this.notify();
      void this.flush();
      return sequence;
    }

    if (this.queue.length >= this.maxQueueSize) {
      // Drop oldest buffered non-head item only if queue saturates
      const dropIndex = this.queue.length > 1 ? 1 : 0;
      this.queue.splice(dropIndex, 1);
    }

    this.queue.push({
      sessionId: params.sessionId,
      content: sequencedContent,
      sequence,
      silent: Boolean(params.silent),
      attempts: 0,
      enqueuedAtMs: nowMs,
      onSuccess: params.onSuccess,
      onError: params.onError,
    });

    this.notify();
    void this.flush();
    return sequence;
  }

  clearSession(sessionId?: string): void {
    this.clearRetryTimer();
    if (!sessionId) {
      this.queue.length = 0;
    } else {
      for (let i = this.queue.length - 1; i >= 0; i -= 1) {
        if (this.queue[i].sessionId === sessionId) {
          this.queue.splice(i, 1);
        }
      }
    }
    this.notify();
  }

  flush(): Promise<void> {
    if (!this.isOnlineFn() || this.queue.length === 0) {
      return this.activeDrainPromise ?? Promise.resolve();
    }
    if (this.activeDrainPromise) {
      this.recheckNeeded = true;
      return this.activeDrainPromise;
    }
    this.clearRetryTimer();
    this.recheckNeeded = false;
    this.activeDrainPromise = this.drain();
    return this.activeDrainPromise;
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      do {
        this.recheckNeeded = false;
        while (this.queue.length > 0) {
          if (!this.isOnlineFn()) {
            // Pause FIFO head cleanly while offline; resume when online event triggers flush()
            return;
          }

          const head = this.queue[0];
          try {
            await this.publishFn(head.sessionId, head.content);
            // Remove only if still at head (clearSession might have altered queue during await)
            if (this.queue[0] === head) {
              this.queue.shift();
              this.notify();
            }
            head.onSuccess?.();
          } catch (err: unknown) {
            if (this.queue[0] !== head) {
              continue;
            }

            if (this.isTerminalErrorFn(err)) {
              // Terminal authorization/RLS/migration failure: drop items for this session
              const failedSessionId = head.sessionId;
              this.clearSession(failedSessionId);
              head.onError?.(err);
              return;
            }

            head.attempts += 1;
            if (!this.isOnlineFn()) {
              // Went offline mid-request; wait for online recovery without failing item
              return;
            }

            if (head.attempts >= 4) {
              // Avoid blocking subsequent newer items forever on a permanently poisoned payload
              this.queue.shift();
              this.notify();
              head.onError?.(err);
              continue;
            }

            const delay = Math.min(
              this.retryMaxDelayMs,
              this.retryBaseDelayMs * Math.pow(2, head.attempts - 1)
            );
            this.clearRetryTimer();
            this.retryTimer = setTimeout(() => {
              this.retryTimer = null;
              void this.flush();
            }, delay);
            return;
          }
        }
      } while (this.recheckNeeded && this.queue.length > 0 && this.isOnlineFn());
    } finally {
      this.processing = false;
      this.recheckNeeded = false;
      this.activeDrainPromise = null;
    }
  }
}

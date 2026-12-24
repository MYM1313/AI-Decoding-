import { createHash } from 'node:crypto';
import type { AnalyzeResponsePayload } from './naraRouterService.ts';
import { MISSING_VISUAL_OR_PASSAGE_RE } from './practiceVerifier.ts';
import {
  areQuestionsEquivalent,
  computeContentFingerprint,
} from '../src/utils/mcqParser.ts';

export interface ServerLockKeyInput {
  question?: string;
  options?: string[];
  recognizedText?: string;
  ocrConfidence?: number;
  imageBase64?: string;
  mimeType?: string;
  clientFingerprint?: string;
}

export interface LockAcquireResult {
  result: AnalyzeResponsePayload;
  fingerprint: string;
  lockRole: 'leader' | 'coalesced' | 'cache-hit';
  deduplicated: boolean;
}

interface CompletedCacheEntry {
  key: string;
  fingerprint: string;
  question: string;
  options: string[];
  result: AnalyzeResponsePayload;
  completedAtMs: number;
  allowNearMatch: boolean;
}

interface InFlightLockEntry {
  key: string;
  fingerprint: string;
  question: string;
  options: string[];
  allowNearMatch: boolean;
  controller: AbortController;
  subscribers: number;
  promise: Promise<AnalyzeResponsePayload>;
}

export interface PracticeRequestLockOptions {
  ttlMs?: number;
  maxCompletedEntries?: number;
  nowMs?: () => number;
}

const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_MAX_COMPLETED = 500;

function makeCancelledError(): Error {
  const err = new Error('Request cancelled by client.');
  (err as Error & { code?: string; status?: number }).code = 'CLIENT_CANCELLED';
  (err as Error & { code?: string; status?: number }).status = 499;
  return err;
}

export function computeImageSha256Short(imageBase64: string, mimeType = 'image/jpeg'): string {
  return createHash('sha256')
    .update(`${mimeType}:${imageBase64}`)
    .digest('hex')
    .slice(0, 24);
}

export function resolveServerRequestFingerprint(input: ServerLockKeyInput): {
  lockKey: string;
  textFingerprint: string;
  isImageRequest: boolean;
  allowsTextCrossMatch: boolean;
} {
  const cleanQuestion = (input.question ?? '').trim();
  const cleanOptions = Array.isArray(input.options)
    ? input.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
    : [];
  const hasImage = Boolean(input.imageBase64 && input.imageBase64.trim().length > 0);
  const referencesVisual = Boolean(
    cleanQuestion && MISSING_VISUAL_OR_PASSAGE_RE.test(cleanQuestion)
  );

  const textFingerprint =
    cleanQuestion.length >= 6
      ? computeContentFingerprint(cleanQuestion, cleanOptions)
      : input.clientFingerprint?.trim() || '';

  if (!hasImage) {
    return {
      lockKey: `text:${textFingerprint || computeImageSha256Short(cleanQuestion || 'empty', 'text/plain')}`,
      textFingerprint,
      isImageRequest: false,
      allowsTextCrossMatch: !referencesVisual,
    };
  }

  const imageHash = computeImageSha256Short(input.imageBase64!, input.mimeType ?? 'image/jpeg');
  const hasReliableOcrForImage =
    cleanQuestion.length >= 10 &&
    !referencesVisual &&
    (input.ocrConfidence === undefined ||
      input.ocrConfidence >= 0.45 ||
      (cleanOptions.length >= 2 && (cleanQuestion.length >= 14 || input.ocrConfidence >= 0.30)));

  if (hasReliableOcrForImage && textFingerprint) {
    return {
      lockKey: `vision_q:${textFingerprint}`,
      textFingerprint,
      isImageRequest: true,
      allowsTextCrossMatch: true,
    };
  }

  return {
    lockKey: `img:${imageHash}`,
    textFingerprint,
    isImageRequest: true,
    allowsTextCrossMatch: !referencesVisual,
  };
}

export function isCacheableCompletedAnalysis(result: AnalyzeResponsePayload): boolean {
  if (!result.hasQuestion || !result.question || !result.question.trim()) {
    return false;
  }
  if (result.isIncomplete) {
    return false;
  }
  if (result.verification?.abstained) {
    return false;
  }
  return true;
}

export class PracticeRequestLockManager {
  private readonly inFlight = new Map<string, InFlightLockEntry>();
  private readonly completed = new Map<string, CompletedCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxCompletedEntries: number;
  private readonly nowMs: () => number;

  private stats = {
    executions: 0,
    coalescedHits: 0,
    cacheHits: 0,
  };

  constructor(options: PracticeRequestLockOptions = {}) {
    this.ttlMs = Math.max(1000, options.ttlMs ?? DEFAULT_TTL_MS);
    this.maxCompletedEntries = Math.max(10, options.maxCompletedEntries ?? DEFAULT_MAX_COMPLETED);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  getStats() {
    return {
      ...this.stats,
      inFlightCount: this.inFlight.size,
      completedCount: this.completed.size,
    };
  }

  clear(): void {
    this.inFlight.clear();
    this.completed.clear();
    this.stats = {
      executions: 0,
      coalescedHits: 0,
      cacheHits: 0,
    };
  }

  private pruneExpired(): void {
    const now = this.nowMs();
    for (const [k, entry] of this.completed.entries()) {
      if (now - entry.completedAtMs > this.ttlMs) {
        this.completed.delete(k);
      }
    }
  }

  private getValidCompleted(key: string): CompletedCacheEntry | null {
    const entry = this.completed.get(key);
    if (!entry) return null;
    if (this.nowMs() - entry.completedAtMs > this.ttlMs) {
      this.completed.delete(key);
      return null;
    }
    // Refresh LRU order
    this.completed.delete(key);
    this.completed.set(key, entry);
    return entry;
  }

  private findEquivalentCompleted(input: ServerLockKeyInput, textFingerprint: string): CompletedCacheEntry | null {
    if (textFingerprint) {
      const exactText = this.getValidCompleted(`text:${textFingerprint}`);
      if (exactText) return exactText;
    }

    const q = (input.question ?? '').trim();
    if (!q || q.length < 6) return null;
    const opts = input.options ?? [];

    // Check recent completed entries in reverse recency order for minor OCR differences
    const entries = Array.from(this.completed.values()).reverse();
    const now = this.nowMs();
    for (const entry of entries) {
      if (now - entry.completedAtMs > this.ttlMs) continue;
      if (!entry.allowNearMatch) continue;
      if (
        areQuestionsEquivalent(
          { fingerprint: entry.fingerprint, question: entry.question, options: entry.options },
          { fingerprint: textFingerprint || undefined, question: q, options: opts }
        )
      ) {
        return entry;
      }
    }
    return null;
  }

  private findEquivalentInFlight(input: ServerLockKeyInput, textFingerprint: string): InFlightLockEntry | null {
    const q = (input.question ?? '').trim();
    if (!q || q.length < 6) return null;
    const opts = input.options ?? [];

    for (const entry of this.inFlight.values()) {
      if (entry.controller.signal.aborted || !entry.allowNearMatch) continue;
      if (textFingerprint && entry.fingerprint && entry.fingerprint === textFingerprint) {
        return entry;
      }
      if (
        entry.question &&
        areQuestionsEquivalent(
          { fingerprint: entry.fingerprint, question: entry.question, options: entry.options },
          { fingerprint: textFingerprint || undefined, question: q, options: opts }
        )
      ) {
        return entry;
      }
    }
    return null;
  }

  private storeCompleted(
    primaryKey: string,
    result: AnalyzeResponsePayload,
    input: ServerLockKeyInput
  ): string {
    this.pruneExpired();
    const resultFingerprint = computeContentFingerprint(result.question, result.options);
    const referencesVisual = MISSING_VISUAL_OR_PASSAGE_RE.test(result.question);
    const entryBase: Omit<CompletedCacheEntry, 'key'> = {
      fingerprint: resultFingerprint,
      question: result.question,
      options: result.options,
      result,
      completedAtMs: this.nowMs(),
      allowNearMatch: !referencesVisual,
    };

    const keysToStore = new Set<string>([primaryKey]);
    if (!referencesVisual && resultFingerprint) {
      keysToStore.add(`text:${resultFingerprint}`);
      if (input.imageBase64) {
        keysToStore.add(`vision_q:${resultFingerprint}`);
      }
    }

    for (const k of keysToStore) {
      this.completed.delete(k);
      this.completed.set(k, { key: k, ...entryBase });
    }

    while (this.completed.size > this.maxCompletedEntries) {
      const oldestKey = this.completed.keys().next().value;
      if (!oldestKey) break;
      this.completed.delete(oldestKey);
    }

    return resultFingerprint;
  }

  private awaitEntryWithSignal(
    entry: InFlightLockEntry,
    signal?: AbortSignal
  ): Promise<AnalyzeResponsePayload> {
    if (!signal) {
      return entry.promise;
    }
    if (signal.aborted) {
      return Promise.reject(makeCancelledError());
    }

    entry.subscribers += 1;
    return new Promise<AnalyzeResponsePayload>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        if (entry.subscribers === 0) {
          this.inFlight.delete(entry.key);
          entry.controller.abort();
        }
        reject(makeCancelledError());
      };

      signal.addEventListener('abort', onAbort, { once: true });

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

  async runWithLock(
    input: ServerLockKeyInput,
    executor: (signal: AbortSignal) => Promise<AnalyzeResponsePayload>,
    signal?: AbortSignal
  ): Promise<LockAcquireResult> {
    if (signal?.aborted) {
      throw makeCancelledError();
    }

    const resolved = resolveServerRequestFingerprint(input);

    // 1. Check completed cache under exact lockKey first
    const directHit = this.getValidCompleted(resolved.lockKey);
    if (directHit) {
      this.stats.cacheHits += 1;
      return {
        result: directHit.result,
        fingerprint: directHit.fingerprint,
        lockRole: 'cache-hit',
        deduplicated: true,
      };
    }

    // 2. For any non-visual-dependent request carrying readable text, check equivalent completed OCR matches
    if (resolved.allowsTextCrossMatch && resolved.textFingerprint) {
      const eqHit = this.findEquivalentCompleted(input, resolved.textFingerprint);
      if (eqHit) {
        this.stats.cacheHits += 1;
        return {
          result: eqHit.result,
          fingerprint: eqHit.fingerprint,
          lockRole: 'cache-hit',
          deduplicated: true,
        };
      }
    }

    // 3. Coalesce onto active in-flight lock if the same or OCR-equivalent question/image is already being processed
    const existing =
      this.inFlight.get(resolved.lockKey) ??
      (resolved.allowsTextCrossMatch
        ? this.findEquivalentInFlight(input, resolved.textFingerprint)
        : null);
    if (existing && !existing.controller.signal.aborted) {
      this.stats.coalescedHits += 1;
      const result = await this.awaitEntryWithSignal(existing, signal);
      const fingerprint = result.hasQuestion
        ? computeContentFingerprint(result.question, result.options)
        : resolved.textFingerprint;
      return {
        result,
        fingerprint,
        lockRole: 'coalesced',
        deduplicated: true,
      };
    }

    // 4. Acquire new in-flight lock as leader
    const controller = new AbortController();
    this.stats.executions += 1;

    const sharedPromise = executor(controller.signal)
      .then((result) => {
        if (isCacheableCompletedAnalysis(result)) {
          const referencesVisual = MISSING_VISUAL_OR_PASSAGE_RE.test(result.question);
          if (!referencesVisual) {
            const resultFp = computeContentFingerprint(result.question, result.options);
            const existingCanonical = this.findEquivalentCompleted(
              { question: result.question, options: result.options },
              resultFp
            );
            if (existingCanonical) {
              // Bind this exact image/request lockKey to the canonical first answer so future
              // identical frames hit cache immediately and NEVER flip options (e.g. A -> B).
              this.completed.delete(resolved.lockKey);
              this.completed.set(resolved.lockKey, {
                ...existingCanonical,
                key: resolved.lockKey,
                completedAtMs: this.nowMs(),
              });
              this.stats.cacheHits += 1;
              return existingCanonical.result;
            }
          }
          this.storeCompleted(resolved.lockKey, result, input);
        }
        return result;
      })
      .finally(() => {
        if (this.inFlight.get(resolved.lockKey) === entry) {
          this.inFlight.delete(resolved.lockKey);
        }
      });

    const entry: InFlightLockEntry = {
      key: resolved.lockKey,
      fingerprint: resolved.textFingerprint,
      question: (input.question ?? '').trim(),
      options: Array.isArray(input.options)
        ? input.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
        : [],
      allowNearMatch: resolved.allowsTextCrossMatch,
      controller,
      subscribers: 0,
      promise: sharedPromise,
    };
    this.inFlight.set(resolved.lockKey, entry);

    const result = await this.awaitEntryWithSignal(entry, signal);
    const fingerprint = result.hasQuestion
      ? computeContentFingerprint(result.question, result.options)
      : resolved.textFingerprint;

    return {
      result,
      fingerprint,
      lockRole: 'leader',
      deduplicated: false,
    };
  }
}

export const defaultPracticeRequestLock = new PracticeRequestLockManager();

export function resetDefaultPracticeRequestLockForTesting(): void {
  defaultPracticeRequestLock.clear();
}

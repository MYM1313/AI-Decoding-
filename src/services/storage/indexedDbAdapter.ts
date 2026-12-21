import type {
  InputUncertaintyKind,
  PracticeResultRecord,
  ScannerSettings,
  UsageStats,
  VerificationSummary,
} from '../../types/study';
import { clampScanRegion, DEFAULT_SCAN_REGION } from '../vision/scanGeometry';

const DB_NAME = 'continuous_practice_scanner_db';
const DB_VERSION = 1;
const STORE_HISTORY = 'history';
const STORE_CACHE = 'cache';
const STORE_META = 'meta';

export const DEFAULT_SETTINGS_VERSION = 4;

export const DEFAULT_SCANNER_SETTINGS: ScannerSettings = {
  samplingIntervalMs: 320,
  minOcrConfidence: 0.3,
  maxRequestsPerSession: 99999,
  cooldownMs: 3000,
  imageMaxDimension: 1280,
  retainImagesOnRequest: false,
  changeSensitivity: 0.06,
  analysisMode: 'smart-hybrid',
  maxOutputTokens: 260,
  scanRegion: DEFAULT_SCAN_REGION,
  optionDisplayLayout: 'horizontal-pairs',
  companionPairingCode: undefined,
  settingsVersion: DEFAULT_SETTINGS_VERSION,
};

export const DEFAULT_USAGE_STATS: UsageStats = {
  sessionRequests: 0,
  totalCachedHits: 0,
  lastRequestTimestamp: 0,
};

export interface StudyStorageAdapter {
  getHistory(): Promise<PracticeResultRecord[]>;
  saveHistoryItem(item: PracticeResultRecord): Promise<PracticeResultRecord[]>;
  deleteHistoryItem(id: string): Promise<PracticeResultRecord[]>;
  clearHistory(): Promise<void>;
  getCachedResult(fingerprint: string): Promise<PracticeResultRecord | null>;
  cacheResult(item: PracticeResultRecord): Promise<void>;
  clearCache(): Promise<void>;
  getSettings(): Promise<ScannerSettings>;
  saveSettings(settings: ScannerSettings): Promise<void>;
}

function sanitizeRecord(raw: unknown): PracticeResultRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    !r.id.trim() ||
    typeof r.question !== 'string' ||
    !r.question.trim() ||
    typeof r.answer !== 'string' ||
    typeof r.explanation !== 'string'
  ) {
    return null;
  }

  const rawItems = Array.isArray(r.items)
    ? r.items
        .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object'))
        .map((it) => ({
          question: typeof it.question === 'string' ? it.question : '',
          options: Array.isArray(it.options)
            ? it.options.filter((o): o is string => typeof o === 'string')
            : [],
          correctOption: typeof it.correctOption === 'string' ? it.correctOption : 'N/A',
          answer: typeof it.answer === 'string' ? it.answer : '',
          explanation: typeof it.explanation === 'string' ? it.explanation : '',
        }))
        .filter((it) => it.question.trim().length > 0 && it.answer.trim().length > 0)
    : undefined;

  const rawVerification =
    r.verification && typeof r.verification === 'object'
      ? (r.verification as Record<string, unknown>)
      : null;
  const rawComplexity = rawVerification?.complexity;
  const complexity: VerificationSummary['complexity'] | null =
    rawComplexity === 'simple' ||
    rawComplexity === 'moderate' ||
    rawComplexity === 'complex'
      ? rawComplexity
      : null;
  const verification: VerificationSummary | undefined =
    rawVerification &&
    complexity !== null &&
    Array.isArray(rawVerification.checksPerformed) &&
    typeof rawVerification.verified === 'boolean' &&
    typeof rawVerification.abstained === 'boolean' &&
    typeof rawVerification.inputClassification === 'string'
      ? {
          complexity,
          checksPerformed: rawVerification.checksPerformed.filter(
            (c): c is string => typeof c === 'string'
          ),
          verified: rawVerification.verified,
          abstained: rawVerification.abstained,
          inputClassification: rawVerification.inputClassification as InputUncertaintyKind,
        }
      : undefined;

  const sourceMode =
    r.sourceMode === 'ocr-text' ||
    r.sourceMode === 'vision-crop' ||
    r.sourceMode === 'manual' ||
    r.sourceMode === 'cached'
      ? r.sourceMode
      : undefined;

  const provider =
    r.provider === 'nararouter' || r.provider === 'local-fast-path'
      ? r.provider
      : undefined;

  const rawUsage =
    r.usage && typeof r.usage === 'object'
      ? (r.usage as Record<string, unknown>)
      : null;
  const usage =
    rawUsage &&
    typeof rawUsage.promptTokens === 'number' &&
    Number.isFinite(rawUsage.promptTokens) &&
    typeof rawUsage.completionTokens === 'number' &&
    Number.isFinite(rawUsage.completionTokens) &&
    typeof rawUsage.totalTokens === 'number' &&
    Number.isFinite(rawUsage.totalTokens)
      ? {
          promptTokens: rawUsage.promptTokens,
          completionTokens: rawUsage.completionTokens,
          totalTokens: rawUsage.totalTokens,
        }
      : undefined;

  return {
    id: r.id,
    fingerprint: typeof r.fingerprint === 'string' ? r.fingerprint : '',
    question: r.question,
    recognizedText: typeof r.recognizedText === 'string' ? r.recognizedText : undefined,
    ocrConfidence:
      typeof r.ocrConfidence === 'number' && Number.isFinite(r.ocrConfidence)
        ? Math.max(0, Math.min(1, r.ocrConfidence))
        : undefined,
    sourceMode,
    options: Array.isArray(r.options)
      ? r.options.filter((o): o is string => typeof o === 'string')
      : [],
    correctOption: typeof r.correctOption === 'string' ? r.correctOption : 'N/A',
    answer: r.answer,
    explanation: r.explanation,
    confidence:
      typeof r.confidence === 'number' && Number.isFinite(r.confidence)
        ? Math.max(0, Math.min(1, r.confidence))
        : 0.5,
    ambiguity: typeof r.ambiguity === 'string' ? r.ambiguity : undefined,
    isIncomplete: typeof r.isIncomplete === 'boolean' ? r.isIncomplete : undefined,
    ...(rawItems && rawItems.length >= 2 ? { items: rawItems } : {}),
    ...(verification ? { verification } : {}),
    ...(provider ? { provider } : {}),
    ...(typeof r.apiKeyId === 'string' && r.apiKeyId.trim() ? { apiKeyId: r.apiKeyId.trim() } : {}),
    ...(typeof r.apiKeyLabel === 'string' && r.apiKeyLabel.trim()
      ? { apiKeyLabel: r.apiKeyLabel.trim() }
      : {}),
    ...(typeof r.modelUsed === 'string' && r.modelUsed.trim() ? { modelUsed: r.modelUsed.trim() } : {}),
    ...(usage ? { usage } : {}),
    processingDurationMs:
      typeof r.processingDurationMs === 'number' && Number.isFinite(r.processingDurationMs)
        ? r.processingDurationMs
        : 0,
    estimatedDurationSeconds:
      typeof r.estimatedDurationSeconds === 'number' &&
      Number.isFinite(r.estimatedDurationSeconds) &&
      r.estimatedDurationSeconds > 0
        ? r.estimatedDurationSeconds
        : undefined,
    countdownStartedAt:
      typeof r.countdownStartedAt === 'string' && r.countdownStartedAt
        ? r.countdownStartedAt
        : undefined,
    timestamp:
      typeof r.timestamp === 'string' && r.timestamp ? r.timestamp : new Date().toISOString(),
    savedImageDataUrl:
      typeof r.savedImageDataUrl === 'string' ? r.savedImageDataUrl : undefined,
  };
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this browser environment.'));
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        const historyStore = db.createObjectStore(STORE_HISTORY, { keyPath: 'id' });
        historyStore.createIndex('timestamp', 'timestamp', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_CACHE)) {
        db.createObjectStore(STORE_CACHE, { keyPath: 'fingerprint' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('Failed to open local IndexedDB storage.'));
  });
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = fn(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB operation failed.'));
    tx.oncomplete = () => db.close();
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    };
  });
}

export function compareHistoryRecordsDesc(
  a: PracticeResultRecord,
  b: PracticeResultRecord
): number {
  const ta = Date.parse(a.timestamp);
  const tb = Date.parse(b.timestamp);
  const validA = Number.isFinite(ta) ? ta : 0;
  const validB = Number.isFinite(tb) ? tb : 0;
  if (validB !== validA) {
    return validB - validA;
  }
  return b.id.localeCompare(a.id);
}

export class IndexedDbStudyStorage implements StudyStorageAdapter {
  private mutationQueue: Promise<unknown> = Promise.resolve();

  private serializeMutation<T>(task: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(task, task);
    this.mutationQueue = next.catch(() => undefined);
    return next;
  }

  private async readSortedHistory(): Promise<PracticeResultRecord[]> {
    const rawItems = await withStore<unknown[]>(STORE_HISTORY, 'readonly', (store) =>
      store.getAll()
    );
    return rawItems
      .map(sanitizeRecord)
      .filter((item): item is PracticeResultRecord => item !== null)
      .sort(compareHistoryRecordsDesc);
  }

  async getHistory(): Promise<PracticeResultRecord[]> {
    // Wait for any pending write mutations so reads observe a consistent sequential state
    await this.mutationQueue;
    return this.readSortedHistory();
  }

  async saveHistoryItem(item: PracticeResultRecord): Promise<PracticeResultRecord[]> {
    return this.serializeMutation(async () => {
      const existing = await this.readSortedHistory();
      const matching = item.fingerprint
        ? existing.filter((entry) => entry.fingerprint && entry.fingerprint === item.fingerprint)
        : [];
      const primaryMatch = matching[0];

      // Remove any duplicate entries for the same fingerprint atomically before saving
      if (matching.length > 1) {
        await Promise.all(
          matching
            .slice(1)
            .map((dup) =>
              withStore(STORE_HISTORY, 'readwrite', (store) => store.delete(dup.id)).catch(
                () => undefined
              )
            )
        );
      }

      const recordToSave: PracticeResultRecord = primaryMatch
        ? { ...item, id: primaryMatch.id }
        : item;

      await withStore(STORE_HISTORY, 'readwrite', (store) => store.put(recordToSave));
      const updated = await this.readSortedHistory();
      const maxHistoryItems = 250;
      if (updated.length > maxHistoryItems) {
        const overflow = updated.slice(maxHistoryItems);
        await Promise.all(
          overflow.map((oldItem) =>
            withStore(STORE_HISTORY, 'readwrite', (store) => store.delete(oldItem.id)).catch(
              () => undefined
            )
          )
        );
        return updated.slice(0, maxHistoryItems);
      }
      return updated;
    });
  }

  async deleteHistoryItem(id: string): Promise<PracticeResultRecord[]> {
    return this.serializeMutation(async () => {
      await withStore(STORE_HISTORY, 'readwrite', (store) => store.delete(id));
      return this.readSortedHistory();
    });
  }

  async clearHistory(): Promise<void> {
    return this.serializeMutation(async () => {
      await withStore(STORE_HISTORY, 'readwrite', (store) => store.clear());
    });
  }

  async getCachedResult(fingerprint: string): Promise<PracticeResultRecord | null> {
    await this.mutationQueue;
    const raw = await withStore<unknown>(STORE_CACHE, 'readonly', (store) =>
      store.get(fingerprint)
    );
    return sanitizeRecord(raw);
  }

  async cacheResult(item: PracticeResultRecord): Promise<void> {
    return this.serializeMutation(async () => {
      // Never retain camera frame snapshots in deduplication cache
      const cacheEntry: PracticeResultRecord = {
        ...item,
        savedImageDataUrl: undefined,
      };
      await withStore(STORE_CACHE, 'readwrite', (store) => store.put(cacheEntry));
    });
  }

  async clearCache(): Promise<void> {
    return this.serializeMutation(async () => {
      await withStore(STORE_CACHE, 'readwrite', (store) => store.clear());
    });
  }

  async getSettings(): Promise<ScannerSettings> {
    await this.mutationQueue;
    const row = await withStore<{ key: string; value: Partial<ScannerSettings> } | undefined>(
      STORE_META,
      'readonly',
      (store) => store.get('settings')
    );
    const savedVersion = row?.value?.settingsVersion ?? 0;
    const isPreV2 = savedVersion < 2;
    const isPreV3 = savedVersion < 3;
    const isPreV4 = savedVersion < 4;
    const merged = { ...DEFAULT_SCANNER_SETTINGS, ...(row?.value ?? {}) };
    const rawConf =
      typeof merged.minOcrConfidence === 'number' && Number.isFinite(merged.minOcrConfidence)
        ? merged.minOcrConfidence === 0.58
          ? 0.3
          : Math.max(0.1, Math.min(0.9, Math.round(merged.minOcrConfidence * 10) / 10))
        : 0.3;
    const samplingIntervalMs =
      merged.samplingIntervalMs === 110 || (isPreV2 && merged.samplingIntervalMs === 220)
        ? 320
        : merged.samplingIntervalMs;
    const cooldownMs =
      merged.cooldownMs === 250 || (isPreV2 && merged.cooldownMs === 1500)
        ? 3000
        : merged.cooldownMs;
    const imageMaxDimension =
      merged.imageMaxDimension === 1920 || (isPreV2 && merged.imageMaxDimension === 1024)
        ? 1280
        : merged.imageMaxDimension;
    const optionDisplayLayout =
      isPreV3 && merged.optionDisplayLayout === 'vertical-pairs'
        ? 'horizontal-pairs'
        : (merged.optionDisplayLayout ?? 'horizontal-pairs');
    const changeSensitivity =
      isPreV4 && typeof merged.changeSensitivity === 'number' && merged.changeSensitivity <= 0.035
        ? 0.06
        : merged.changeSensitivity;
    return {
      ...merged,
      samplingIntervalMs,
      cooldownMs,
      imageMaxDimension,
      minOcrConfidence: rawConf,
      changeSensitivity,
      optionDisplayLayout,
      scanRegion: clampScanRegion(merged.scanRegion ?? DEFAULT_SCAN_REGION),
      settingsVersion: DEFAULT_SETTINGS_VERSION,
    };
  }

  async saveSettings(settings: ScannerSettings): Promise<void> {
    return this.serializeMutation(async () => {
      await withStore(STORE_META, 'readwrite', (store) =>
        store.put({
          key: 'settings',
          value: { ...settings, settingsVersion: DEFAULT_SETTINGS_VERSION },
        })
      );
    });
  }
}

export const studyIndexedDb: StudyStorageAdapter = new IndexedDbStudyStorage();

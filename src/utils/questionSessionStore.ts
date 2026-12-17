import type { ParsedMcqQuestion, PracticeResultRecord } from '../types/study';
import { areDistinctPracticeQuestions, computeContentFingerprint, normalizePracticeText } from './mcqParser';
import { estimateHumanSolvingTime } from './solvingTimeEstimator';

export const QUESTION_SESSION_STORAGE_KEY = 'practice_scanner_question_session_v1';
const MAX_COMPLETED_ENTRIES = 80;

export interface CompletedQuestionEntry {
  fingerprint: string;
  questionId: string;
  question: string;
  options: string[];
  completedAt: string;
  estimatedDurationSeconds: number;
  countdownStartedAt: string;
  result: PracticeResultRecord;
}

export interface PersistedQuestionSessionState {
  activeFingerprint: string | null;
  activeEntry: CompletedQuestionEntry | null;
  completedByFingerprint: Record<string, CompletedQuestionEntry>;
  completedOrder: string[];
}

export interface CompletedQuestionMatch {
  entry: CompletedQuestionEntry;
  matchType: 'exact-fingerprint' | 'equivalent-ocr';
}

export interface CompleteQuestionOutcome {
  state: PersistedQuestionSessionState;
  entry: CompletedQuestionEntry;
  preservedResult: PracticeResultRecord;
  isNewQuestion: boolean;
  timerReset: boolean;
}

export function createEmptyQuestionSessionState(): PersistedQuestionSessionState {
  return {
    activeFingerprint: null,
    activeEntry: null,
    completedByFingerprint: {},
    completedOrder: [],
  };
}

function sanitizeResultForSessionStorage(record: PracticeResultRecord): PracticeResultRecord {
  // Never store large base64 camera images in localStorage
  return {
    ...record,
    savedImageDataUrl: undefined,
  };
}

function isValidEntry(raw: unknown): raw is CompletedQuestionEntry {
  if (!raw || typeof raw !== 'object') return false;
  const e = raw as Record<string, unknown>;
  if (
    typeof e.fingerprint !== 'string' ||
    !e.fingerprint ||
    typeof e.questionId !== 'string' ||
    !e.questionId ||
    typeof e.question !== 'string' ||
    !e.question.trim() ||
    typeof e.completedAt !== 'string' ||
    typeof e.estimatedDurationSeconds !== 'number' ||
    !Number.isFinite(e.estimatedDurationSeconds) ||
    e.estimatedDurationSeconds <= 0 ||
    typeof e.countdownStartedAt !== 'string' ||
    !e.result ||
    typeof e.result !== 'object'
  ) {
    return false;
  }
  return true;
}

export function loadQuestionSessionState(
  storage?: Pick<Storage, 'getItem'> | null
): PersistedQuestionSessionState {
  const store =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (!store) return createEmptyQuestionSessionState();

  try {
    const raw = store.getItem(QUESTION_SESSION_STORAGE_KEY);
    if (!raw) return createEmptyQuestionSessionState();
    const parsed = JSON.parse(raw) as Partial<PersistedQuestionSessionState> | null;
    if (!parsed || typeof parsed !== 'object') {
      return createEmptyQuestionSessionState();
    }

    const completedByFingerprint: Record<string, CompletedQuestionEntry> = {};
    const rawMap = parsed.completedByFingerprint;
    if (rawMap && typeof rawMap === 'object') {
      for (const [fp, entry] of Object.entries(rawMap)) {
        if (isValidEntry(entry)) {
          completedByFingerprint[fp] = {
            ...entry,
            result: sanitizeResultForSessionStorage(entry.result),
          };
        }
      }
    }

    const completedOrder = Array.isArray(parsed.completedOrder)
      ? parsed.completedOrder.filter(
          (fp): fp is string => typeof fp === 'string' && Boolean(completedByFingerprint[fp])
        )
      : Object.keys(completedByFingerprint);

    for (const fp of Object.keys(completedByFingerprint)) {
      if (!completedOrder.includes(fp)) {
        completedOrder.push(fp);
      }
    }

    const activeFingerprint =
      typeof parsed.activeFingerprint === 'string' &&
      Boolean(completedByFingerprint[parsed.activeFingerprint])
        ? parsed.activeFingerprint
        : null;

    const activeEntry =
      activeFingerprint && completedByFingerprint[activeFingerprint]
        ? completedByFingerprint[activeFingerprint]
        : isValidEntry(parsed.activeEntry)
          ? {
              ...parsed.activeEntry,
              result: sanitizeResultForSessionStorage(parsed.activeEntry.result),
            }
          : null;

    if (activeEntry && !completedByFingerprint[activeEntry.fingerprint]) {
      completedByFingerprint[activeEntry.fingerprint] = activeEntry;
      if (!completedOrder.includes(activeEntry.fingerprint)) {
        completedOrder.unshift(activeEntry.fingerprint);
      }
    }

    return {
      activeFingerprint: activeEntry?.fingerprint ?? activeFingerprint,
      activeEntry,
      completedByFingerprint,
      completedOrder: completedOrder.slice(0, MAX_COMPLETED_ENTRIES),
    };
  } catch {
    return createEmptyQuestionSessionState();
  }
}

export function saveQuestionSessionState(
  state: PersistedQuestionSessionState,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  const store =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (!store) return;

  try {
    const compactMap: Record<string, CompletedQuestionEntry> = {};
    for (const fp of state.completedOrder.slice(0, MAX_COMPLETED_ENTRIES)) {
      const entry = state.completedByFingerprint[fp];
      if (entry) {
        compactMap[fp] = {
          ...entry,
          result: sanitizeResultForSessionStorage(entry.result),
        };
      }
    }
    const payload: PersistedQuestionSessionState = {
      activeFingerprint: state.activeFingerprint,
      activeEntry: state.activeEntry
        ? {
            ...state.activeEntry,
            result: sanitizeResultForSessionStorage(state.activeEntry.result),
          }
        : null,
      completedByFingerprint: compactMap,
      completedOrder: state.completedOrder.slice(0, MAX_COMPLETED_ENTRIES),
    };
    store.setItem(QUESTION_SESSION_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export function clearQuestionSessionState(
  storage?: Pick<Storage, 'removeItem'> | null
): void {
  const store =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (!store) return;
  try {
    store.removeItem(QUESTION_SESSION_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function findCompletedQuestion(
  state: PersistedQuestionSessionState,
  candidate: { fingerprint?: string; question: string; options?: string[] }
): CompletedQuestionMatch | null {
  const cleanQuestion = candidate.question.trim();
  const cleanOptions = candidate.options ?? [];

  const canonicalFp = cleanQuestion
    ? computeContentFingerprint(cleanQuestion, cleanOptions)
    : candidate.fingerprint?.trim() || '';

  if (canonicalFp && state.completedByFingerprint[canonicalFp]) {
    return {
      entry: state.completedByFingerprint[canonicalFp],
      matchType: 'exact-fingerprint',
    };
  }
  if (
    candidate.fingerprint &&
    candidate.fingerprint !== canonicalFp &&
    state.completedByFingerprint[candidate.fingerprint]
  ) {
    return {
      entry: state.completedByFingerprint[candidate.fingerprint],
      matchType: 'exact-fingerprint',
    };
  }

  if (!cleanQuestion) return null;

  // Check active entry first, then recent completed entries for minor OCR/formatting variations
  const candidatePool: CompletedQuestionEntry[] = [];
  if (state.activeEntry) {
    candidatePool.push(state.activeEntry);
  }
  for (const fp of state.completedOrder) {
    const entry = state.completedByFingerprint[fp];
    if (entry && entry !== state.activeEntry) {
      candidatePool.push(entry);
    }
  }

  for (const entry of candidatePool) {
    const distinct = areDistinctPracticeQuestions(
      {
        fingerprint: entry.fingerprint,
        question: entry.question,
        options: entry.options,
      },
      {
        fingerprint: canonicalFp || candidate.fingerprint,
        question: cleanQuestion,
        options: cleanOptions,
      }
    );
    if (!distinct) {
      return {
        entry,
        matchType: 'equivalent-ocr',
      };
    }
  }

  return null;
}

export function isQuestionCompleted(
  state: PersistedQuestionSessionState,
  candidate: { fingerprint?: string; question: string; options?: string[] }
): boolean {
  return findCompletedQuestion(state, candidate) !== null;
}

export function completeQuestionSession(
  state: PersistedQuestionSessionState,
  record: PracticeResultRecord,
  options?: { nowIso?: string }
): CompleteQuestionOutcome {
  const canonicalFp =
    record.fingerprint && record.fingerprint.trim()
      ? record.fingerprint.trim()
      : computeContentFingerprint(record.question, record.options ?? []);

  const existingMatch = findCompletedQuestion(state, {
    fingerprint: canonicalFp,
    question: record.question,
    options: record.options,
  });

  if (existingMatch) {
    const existing = existingMatch.entry;
    const nextOrder = [
      existing.fingerprint,
      ...state.completedOrder.filter((fp) => fp !== existing.fingerprint),
    ].slice(0, MAX_COMPLETED_ENTRIES);

    const nextState: PersistedQuestionSessionState = {
      activeFingerprint: existing.fingerprint,
      activeEntry: existing,
      completedByFingerprint: { ...state.completedByFingerprint },
      completedOrder: nextOrder,
    };

    return {
      state: nextState,
      entry: existing,
      preservedResult: existing.result,
      isNewQuestion: false,
      timerReset: false,
    };
  }

  const estimate = estimateHumanSolvingTime(record.question, record.options?.length || 4);
  const estimatedDurationSeconds =
    typeof record.estimatedDurationSeconds === 'number' &&
    Number.isFinite(record.estimatedDurationSeconds) &&
    record.estimatedDurationSeconds > 0
      ? record.estimatedDurationSeconds
      : estimate.seconds;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const countdownStartedAt = record.countdownStartedAt || record.timestamp || nowIso;

  const enrichedRecord: PracticeResultRecord = {
    ...record,
    fingerprint: canonicalFp,
    estimatedDurationSeconds,
    countdownStartedAt,
  };

  const newEntry: CompletedQuestionEntry = {
    fingerprint: canonicalFp,
    questionId: enrichedRecord.id,
    question: enrichedRecord.question,
    options: enrichedRecord.options ?? [],
    completedAt: enrichedRecord.timestamp || nowIso,
    estimatedDurationSeconds,
    countdownStartedAt,
    result: sanitizeResultForSessionStorage(enrichedRecord),
  };

  const nextOrder = [
    canonicalFp,
    ...state.completedOrder.filter((fp) => fp !== canonicalFp),
  ].slice(0, MAX_COMPLETED_ENTRIES);

  const nextMap: Record<string, CompletedQuestionEntry> = {};
  for (const fp of nextOrder) {
    if (fp === canonicalFp) {
      nextMap[fp] = newEntry;
    } else if (state.completedByFingerprint[fp]) {
      nextMap[fp] = state.completedByFingerprint[fp];
    }
  }

  const nextState: PersistedQuestionSessionState = {
    activeFingerprint: canonicalFp,
    activeEntry: newEntry,
    completedByFingerprint: nextMap,
    completedOrder: nextOrder,
  };

  return {
    state: nextState,
    entry: newEntry,
    preservedResult: enrichedRecord,
    isNewQuestion: true,
    timerReset: true,
  };
}

export function buildParsedQuestionFromResult(record: PracticeResultRecord): ParsedMcqQuestion {
  const fp = record.fingerprint || computeContentFingerprint(record.question, record.options ?? []);
  return {
    rawText: record.recognizedText || [record.question, ...(record.options ?? [])].join('\n'),
    normalizedText: normalizePracticeText(record.question),
    question: record.question,
    options: record.options ?? [],
    confidence: record.ocrConfidence ?? record.confidence ?? 0.9,
    isValidPracticeQuestion: true,
    isUncertain: Boolean(record.isIncomplete || record.ambiguity),
    isIncomplete: Boolean(record.isIncomplete),
    uncertaintyReasons: record.ambiguity ? [record.ambiguity] : [],
    fingerprint: fp,
  };
}

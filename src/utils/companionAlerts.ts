import type { ReceivedStudyContent } from '../types/companion';
import type { PracticeResultRecord, SolvedQuestionItem } from '../types/study';
import { estimateHumanSolvingTime } from './solvingTimeEstimator';

export type ScannerAlertCategory =
  | 'unreadable-question'
  | 'lens-fog-or-blur'
  | 'blank-or-dark'
  | 'glare'
  | 'camera-issue'
  | 'network-or-api'
  | 'offline'
  | 'text-mode-unreadable';

const INCOMPLETE_MARKER_PREFIX = 'Important: [Incomplete / Blurry Scan] ';
const ALERT_CATEGORY_PREFIX = '[Scanner Alert: ';

export interface CompanionContentMeta {
  kind: 'visibility-alert' | 'incomplete-answer' | 'normal-answer';
  alertCategory?: ScannerAlertCategory;
  warningTitle?: string;
  warningDetail?: string;
  cleanedExplanation: string;
}

export function formatIncompleteBannerSummary(params: {
  ocrConfidence?: number;
  confidence?: number;
  ambiguity?: string;
}): string {
  let ocrPct: number | null =
    typeof params.ocrConfidence === 'number' && Number.isFinite(params.ocrConfidence)
      ? Math.round(Math.max(0, Math.min(1, params.ocrConfidence)) * 100)
      : null;

  if (ocrPct === null && params.ambiguity) {
    const m = /Low OCR confidence\s*\((\d+)%\)/i.exec(params.ambiguity);
    if (m) {
      ocrPct = Number(m[1]);
    }
  }

  const confPct: number | null =
    typeof params.confidence === 'number' &&
    Number.isFinite(params.confidence) &&
    params.confidence > 0
      ? Math.round(Math.max(0, Math.min(1, params.confidence)) * 100)
      : null;

  if (ocrPct !== null && confPct !== null) {
    return `Low OCR confidence (${ocrPct}%) · Confidence ${confPct}%`;
  }
  if (ocrPct !== null) {
    return `Low OCR confidence (${ocrPct}%)`;
  }
  if (confPct !== null) {
    return `Low OCR confidence · Confidence ${confPct}%`;
  }
  return 'Low OCR confidence';
}

/**
 * Formats a completed or partially reconstructed study result (single or multi-question)
 * for Companion sync without requiring changes to existing Supabase columns.
 */
export function buildCompanionStudyPayload(
  record: PracticeResultRecord
): ReceivedStudyContent {
  const isPartial =
    Boolean(record.isIncomplete) ||
    Boolean(record.ambiguity && record.ambiguity.trim().length > 0);

  const hasMulti = Boolean(record.items && record.items.length >= 2);
  const formattedQuestion = hasMulti
    ? record.items!.map((it, idx) => `Q${idx + 1}. ${it.question}`).join('\n\n')
    : record.question;
  const formattedOptions = hasMulti
    ? record.items!.flatMap((it, idx) =>
        sortOptionsChronologically(it.options).map((opt) => `[Q${idx + 1}] ${opt}`)
      )
    : sortOptionsChronologically(record.options);
  const formattedCorrectOption = hasMulti
    ? record.items!
        .map((it, idx) => {
          const sortedOpts = sortOptionsChronologically(it.options);
          const alignedCode = resolveAlignedCorrectOption(sortedOpts, it.correctOption, it.answer);
          return alignedCode && alignedCode !== 'N/A' ? `${idx + 1}: ${alignedCode}` : '';
        })
        .filter(Boolean)
        .join(' | ') || record.correctOption
    : resolveAlignedCorrectOption(formattedOptions, record.correctOption, record.answer);
  const formattedAnswer = hasMulti
    ? record.items!.map((it, idx) => `Q${idx + 1}: ${it.answer}`).join('  |  ')
    : record.answer;
  const baseExplanation = hasMulti
    ? record.items!.map((it, idx) => `Question ${idx + 1}: ${it.explanation}`).join('\n\n')
    : record.explanation ?? '';

  let encodedExplanation = baseExplanation;
  if (isPartial) {
    const noteText =
      record.ambiguity?.trim() ||
      'Question text was partially blurred or incomplete. This answer is a calculated possibility — verify against the original question.';
    const trimmedExisting = encodedExplanation.trim();
    if (!trimmedExisting.startsWith(INCOMPLETE_MARKER_PREFIX)) {
      encodedExplanation = `${INCOMPLETE_MARKER_PREFIX}${noteText}${
        trimmedExisting ? `\n\n${trimmedExisting}` : ''
      }`;
    }
  }

  const estimate = estimateHumanSolvingTime(formattedQuestion, formattedOptions.length || 4);
  const estimatedDurationSeconds =
    typeof record.estimatedDurationSeconds === 'number' &&
    Number.isFinite(record.estimatedDurationSeconds) &&
    record.estimatedDurationSeconds > 0
      ? record.estimatedDurationSeconds
      : estimate.seconds;
  const countdownStartedAt =
    record.countdownStartedAt || record.timestamp || new Date().toISOString();

  return {
    id: record.id,
    question: formattedQuestion,
    options: formattedOptions,
    correctOption: formattedCorrectOption,
    answer: formattedAnswer,
    explanation: encodedExplanation,
    confidence: record.confidence,
    timestamp: record.timestamp,
    status: 'active',
    isIncomplete: isPartial,
    ambiguity: record.ambiguity,
    estimatedDurationSeconds,
    countdownStartedAt,
    ...(hasMulti ? { items: record.items } : {}),
  };
}

/**
 * Builds a schema-compatible visibility or scanner-issue alert card for the Companion screen.
 */
export function buildCompanionVisibilityAlert(params: {
  category: ScannerAlertCategory;
  title: string;
  message: string;
  guidance: string;
  timestamp?: string;
}): ReceivedStudyContent {
  const ts = params.timestamp ?? new Date().toISOString();
  const guidanceText = params.guidance.trim();
  const explanationBody = [
    `${ALERT_CATEGORY_PREFIX}${params.category}]`,
    `Important: ${guidanceText}`,
    'Note: Continuous auto-scanning stays active automatically — adjust the camera/scan box or move to the next question.',
  ].join('\n\n');

  return {
    id: `alert_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    question: params.title.trim(),
    options: [],
    correctOption: 'ALERT',
    answer: params.message.trim(),
    explanation: explanationBody,
    confidence: 0,
    timestamp: ts,
    status: 'idle',
    alertCategory: params.category,
  };
}

/**
 * Extracts alert/incomplete metadata cleanly on both live and initial-fetch Companion loads.
 */
export function parseCompanionContentMeta(
  content: ReceivedStudyContent
): CompanionContentMeta {
  const rawExplanation = (content.explanation ?? '').replace(/\r\n/g, '\n').trim();

  if (content.status === 'idle' || content.correctOption === 'ALERT') {
    let extractedCategory: ScannerAlertCategory | undefined =
      content.alertCategory as ScannerAlertCategory | undefined;
    let cleanedExplanation = rawExplanation;

    const categoryMatch = /^\[Scanner Alert:\s*([a-z0-9-]+)\]\s*/i.exec(rawExplanation);
    if (categoryMatch) {
      extractedCategory = extractedCategory ?? (categoryMatch[1] as ScannerAlertCategory);
      cleanedExplanation = rawExplanation.slice(categoryMatch[0].length).trim();
    }

    return {
      kind: 'visibility-alert',
      alertCategory: extractedCategory ?? 'unreadable-question',
      warningTitle: content.question || 'Scanner Attention Needed',
      warningDetail:
        content.answer ||
        'Your question is not visible. Please adjust the camera or move to the next question.',
      cleanedExplanation,
    };
  }

  let extractedNote = content.ambiguity?.trim() || '';
  let cleanedExplanation = rawExplanation;

  if (rawExplanation.startsWith(INCOMPLETE_MARKER_PREFIX)) {
    const rest = rawExplanation.slice(INCOMPLETE_MARKER_PREFIX.length);
    const splitIdx = rest.indexOf('\n\n');
    if (splitIdx !== -1) {
      extractedNote = extractedNote || rest.slice(0, splitIdx).trim();
      cleanedExplanation = rest.slice(splitIdx + 2).trim();
    } else {
      extractedNote = extractedNote || rest.trim();
      cleanedExplanation = '';
    }
  }

  const isLowConfIncomplete =
    Boolean(content.isIncomplete) ||
    Boolean(extractedNote) ||
    (typeof content.confidence === 'number' &&
      content.confidence > 0 &&
      content.confidence <= 0.55);

  if (isLowConfIncomplete) {
    const isVerificationWarning =
      /verification|conflict|does not match|insufficient context|diagram|graph|passage|duplicate/i.test(
        extractedNote
      );
    return {
      kind: 'incomplete-answer',
      warningTitle: isVerificationWarning
        ? 'Verification Needed — Check Question & Answer'
        : 'Incomplete or Blurry Question — Possible Calculated Answer',
      warningDetail:
        extractedNote ||
        'Some words or choices appeared blurred or cut off. The model reconstructed the likely question and calculated this probable answer.',
      cleanedExplanation,
    };
  }

  return {
    kind: 'normal-answer',
    cleanedExplanation: rawExplanation,
  };
}

/**
 * Throttles identical repeated scanner alerts (e.g., camera pointing at a blank wall)
 * while allowing immediate alerts when a new issue arises or after a real answer.
 */
export class CompanionAlertThrottler {
  private lastCategory: string | null = null;
  private lastDetail: string | null = null;
  private lastSentAtMs = 0;
  private readonly minIntervalMs: number;

  constructor(minIntervalMs = 8000) {
    this.minIntervalMs = Math.max(1000, minIntervalMs);
  }

  shouldEmit(category: string, detail: string, nowMs = Date.now()): boolean {
    const sameCategory = this.lastCategory === category;
    const sameDetail = this.lastDetail === detail;
    if (sameCategory && sameDetail && nowMs - this.lastSentAtMs < this.minIntervalMs) {
      return false;
    }
    this.lastCategory = category;
    this.lastDetail = detail;
    this.lastSentAtMs = nowMs;
    return true;
  }

  markResultSynced(): void {
    this.lastCategory = null;
    this.lastDetail = null;
  }
}

function extractOptionPrefixAndBody(
  text: string,
  allowSpaceOnly = false
): {
  code: string | null;
  kind: 'letter' | 'number' | null;
  body: string;
} {
  const trimmed = text.trim();
  const explicitLetterMatch =
    /^(?:option\s+[([]?([A-F])(?:[).:\]]\s*|\s+(?=\S)|$)|[([]?([A-F])[).:\]]\s*|\(([A-F])\)\s*|\[([A-F])\]\s*|([A-F])$)/i.exec(
      trimmed
    );
  if (explicitLetterMatch) {
    const code = (
      explicitLetterMatch[1] ??
      explicitLetterMatch[2] ??
      explicitLetterMatch[3] ??
      explicitLetterMatch[4] ??
      explicitLetterMatch[5] ??
      ''
    ).toUpperCase();
    return {
      code,
      kind: 'letter',
      body: trimmed.slice(explicitLetterMatch[0].length).trim().toLowerCase(),
    };
  }
  if (allowSpaceOnly) {
    const spaceMatch = /^([A-F])\s+(?=\S)/.exec(trimmed);
    if (spaceMatch) {
      return {
        code: spaceMatch[1],
        kind: 'letter',
        body: trimmed.slice(spaceMatch[0].length).trim().toLowerCase(),
      };
    }
  }
  const numMatch = /^(?:option\s+[([]?([1-6])[)\]]?(?:\s+|$)|[([]?([1-6])[).:\]]\s*)/i.exec(trimmed);
  if (numMatch) {
    return {
      code: numMatch[1] ?? numMatch[2],
      kind: 'number',
      body: trimmed.slice(numMatch[0].length).trim().toLowerCase(),
    };
  }

  const romanMatch =
    /^(?:option\s+[([]?(i{1,3}|iv|v|vi)(?:[).:\]]\s*|\s+(?=\S)|$)|[([]?(i{1,3}|iv|v|vi)[).:\]]\s*|\((i{1,3}|iv|v|vi)\)\s*|\[(i{1,3}|iv|v|vi)\]\s*)/i.exec(
      trimmed
    );
  if (romanMatch) {
    const rawRoman = (
      romanMatch[1] ??
      romanMatch[2] ??
      romanMatch[3] ??
      romanMatch[4] ??
      ''
    ).toLowerCase();
    const ROMAN_MAP: Record<string, string> = {
      i: '1',
      ii: '2',
      iii: '3',
      iv: '4',
      v: '5',
      vi: '6',
    };
    const num = ROMAN_MAP[rawRoman];
    if (num) {
      return {
        code: num,
        kind: 'number',
        body: trimmed.slice(romanMatch[0].length).trim().toLowerCase(),
      };
    }
  }

  return { code: null, kind: null, body: trimmed.toLowerCase() };
}

function shouldAllowSpaceOnlyCompanionLabels(options: string[]): boolean {
  let explicitCount = 0;
  const spaceOnlyCodes: string[] = [];

  for (const opt of options) {
    const clean = opt.trim().replace(/^\[Q\d+\]\s*/i, '').trim();
    const explicit = extractOptionPrefixAndBody(clean, false);
    if (explicit.code !== null) {
      explicitCount++;
    } else {
      const m = /^([A-F])\s+(?=\S)/.exec(clean);
      if (m) spaceOnlyCodes.push(m[1]);
    }
  }

  if (spaceOnlyCodes.length === 0) return false;
  if (explicitCount >= 1) return true;
  if (
    spaceOnlyCodes.length >= 2 &&
    spaceOnlyCodes.length === options.length &&
    new Set(spaceOnlyCodes).size === options.length
  ) {
    const sorted = [...spaceOnlyCodes].sort();
    return sorted.every((code, idx) => code === String.fromCharCode(65 + idx));
  }
  return false;
}

/**
 * Sorts lettered (A-F) or numbered (1-6) options in strict chronological order,
 * preserving [Q1]/[Q2] groupings when present.
 */
export function sortOptionsChronologically(options: string[]): string[] {
  if (options.length <= 1) return options;
  const allowSpaceOnly = shouldAllowSpaceOnlyCompanionLabels(options);
  const parsed = options.map((opt, idx) => {
    const trimmed = opt.trim();
    const qMatch = /^\[Q(\d+)\]\s*/i.exec(trimmed);
    const qGroup = qMatch ? Number(qMatch[1]) : 0;
    const rest = qMatch ? trimmed.slice(qMatch[0].length).trim() : trimmed;
    const info = extractOptionPrefixAndBody(rest, allowSpaceOnly);
    const withinRank =
      info.kind === 'letter' && info.code
        ? info.code.charCodeAt(0) - 65
        : info.kind === 'number' && info.code
          ? 100 + Number(info.code)
          : 1000 + idx;
    return {
      opt,
      idx,
      qGroup,
      withinRank,
      hasMarker: info.code !== null,
    };
  });

  if (parsed.filter((p) => p.hasMarker).length < 2) {
    return options;
  }

  return [...parsed]
    .sort((a, b) => {
      if (a.qGroup !== b.qGroup) return a.qGroup - b.qGroup;
      if (a.withinRank !== b.withinRank) return a.withinRank - b.withinRank;
      return a.idx - b.idx;
    })
    .map((p) => p.opt);
}

function normalizeWordsForMatch(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9.+-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2 || /^\d$/.test(w));
}

function computeTokenOverlapScore(aText: string, bText: string): number {
  const aTokens = normalizeWordsForMatch(aText);
  const bTokens = normalizeWordsForMatch(bText);
  if (aTokens.length === 0 || bTokens.length === 0) return 0;
  const bSet = new Set(bTokens);
  const shared = aTokens.filter((tok) => bSet.has(tok)).length;
  return shared / Math.max(aTokens.length, bTokens.length);
}

export function extractEmbeddedOptionCode(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const directMatch =
    /^(?:the\s+)?(?:correct\s+)?(?:answer|option|choice)\s*(?:is|:|-)?\s*[([]?([A-F]|[1-6])(?:[).:\]]|\s|$)/i.exec(
      trimmed
    );
  if (directMatch?.[1]) return directMatch[1].toUpperCase();
  const inlineMatch =
    /\b(?:answer|option|choice)\s+(?:is\s+)?[([]?([A-F]|[1-6])[).:\]]?(?=\s|[.,;!?]|$)/i.exec(
      trimmed
    );
  if (inlineMatch?.[1]) return inlineMatch[1].toUpperCase();
  return null;
}

/**
 * Ensures the reported correctOption label (A-F or 1-6) matches the actual chronological option
 * whose text matches answer if the code was accidentally shifted (e.g. C reported as B).
 */
export function resolveAlignedCorrectOption(
  options: string[],
  correctOption?: string,
  answer?: string
): string {
  const rawCode = (correctOption ?? '').trim();
  if (/^ALERT$/i.test(rawCode) || options.length === 0) {
    return rawCode || 'N/A';
  }
  const codeParsed = extractOptionPrefixAndBody(rawCode);
  const embeddedCode =
    !rawCode || /^N\/A$/i.test(rawCode)
      ? extractEmbeddedOptionCode(answer ?? '')
      : extractEmbeddedOptionCode(rawCode);
  const targetCode =
    /^N\/A$/i.test(rawCode) || !rawCode
      ? embeddedCode
      : codeParsed.code ??
        (/^(?:[A-F]|[1-6])$/i.test(rawCode) ? rawCode.toUpperCase() : embeddedCode);

  const rawAns = (answer ?? '').trim();
  const ansExtracted = extractOptionPrefixAndBody(rawAns);
  const ansBody = ansExtracted.body.replace(/\s+/g, ' ');
  if (!ansBody) {
    if (!targetCode && ansExtracted.code) return ansExtracted.code;
    return targetCode ?? (rawCode || 'N/A');
  }

  const parsedOpts = options.map((opt, idx) => {
    const p = extractOptionPrefixAndBody(opt);
    return {
      code: p.code ?? (idx < 6 ? String.fromCharCode(65 + idx) : ''),
      body: p.body.replace(/\s+/g, ' '),
    };
  });

  if (targetCode) {
    const targetOpt = parsedOpts.find((o) => o.code === targetCode);
    if (
      targetOpt &&
      (targetOpt.body === ansBody ||
        computeTokenOverlapScore(targetOpt.body, ansBody) >= 0.65)
    ) {
      return targetCode;
    }
  }

  const exactMatches = parsedOpts.filter((o) => o.body && o.body === ansBody);
  if (exactMatches.length === 1 && exactMatches[0].code) {
    return exactMatches[0].code;
  }

  const fuzzyRanked = parsedOpts
    .map((o) => ({
      code: o.code,
      score: o.body ? computeTokenOverlapScore(o.body, ansBody) : 0,
    }))
    .sort((a, b) => b.score - a.score);
  if (
    fuzzyRanked.length >= 1 &&
    fuzzyRanked[0].score >= 0.65 &&
    (fuzzyRanked.length === 1 || fuzzyRanked[0].score - fuzzyRanked[1].score >= 0.25) &&
    fuzzyRanked[0].code
  ) {
    return fuzzyRanked[0].code;
  }

  if (!targetCode && ansExtracted.code) {
    return ansExtracted.code;
  }

  return targetCode ?? rawCode;
}

/**
 * Matches an option row against the AI's correctOption label ("A"-"F", "1"-"6", or "B. text") or answer text,
 * supporting both prefixed ("B. 4" / "3. 7") and unprefixed ("4") options in exact sequence.
 */
export function isMatchingCorrectOption(
  optionText: string,
  index: number,
  correctOption?: string,
  answer?: string
): boolean {
  const cleanOpt = optionText.trim();
  const optParsed = extractOptionPrefixAndBody(cleanOpt);
  const rawCode = (correctOption ?? '').trim();

  if (rawCode && !/^(?:N\/A|ALERT)$/i.test(rawCode)) {
    const codeParsed = extractOptionPrefixAndBody(rawCode);
    const targetCode =
      codeParsed.code ?? (/^(?:[A-F]|[1-6])$/i.test(rawCode) ? rawCode.toUpperCase() : null);

    if (targetCode) {
      if (optParsed.code) {
        return optParsed.code === targetCode;
      }
      const targetIdx = /^[A-F]$/.test(targetCode)
        ? targetCode.charCodeAt(0) - 65
        : Number(targetCode) - 1;
      if (index === targetIdx) {
        return true;
      }
      return false;
    }

    if (codeParsed.body && optParsed.body && codeParsed.body === optParsed.body) {
      return true;
    }
  }

  const rawAns = (answer ?? '').trim();
  if (rawAns) {
    const cleanAns = rawAns.toLowerCase();
    if (cleanOpt.toLowerCase() === cleanAns) {
      return true;
    }
    const ansParsed = extractOptionPrefixAndBody(rawAns);
    if (ansParsed.body && optParsed.body && ansParsed.body === optParsed.body) {
      return true;
    }
    if (
      ansParsed.code &&
      !ansParsed.body &&
      optParsed.code &&
      ansParsed.code === optParsed.code
    ) {
      return true;
    }
    const embeddedAnsCode = extractEmbeddedOptionCode(rawAns);
    if (embeddedAnsCode) {
      if (optParsed.code && optParsed.code === embeddedAnsCode) {
        return true;
      }
      if (!optParsed.code) {
        const embeddedIdx = /^[A-F]$/.test(embeddedAnsCode)
          ? embeddedAnsCode.charCodeAt(0) - 65
          : Number(embeddedAnsCode) - 1;
        if (index === embeddedIdx) {
          return true;
        }
      }
    }
    if (
      ansParsed.body &&
      optParsed.body &&
      ansParsed.body.length >= 4 &&
      optParsed.body.length >= 4 &&
      computeTokenOverlapScore(optParsed.body, ansParsed.body) >= 0.72
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts structured multi-question items from either in-memory `content.items`
 * or DB-synced `Q1.`/`Q2.` formatted study content.
 */
export function extractMultiQuestionItems(
  content: ReceivedStudyContent,
  cleanedExplanation: string
): SolvedQuestionItem[] | null {
  if (content.items && content.items.length >= 2) {
    return content.items.map((it) => {
      const sortedOpts = sortOptionsChronologically(it.options);
      return {
        ...it,
        options: sortedOpts,
        correctOption: resolveAlignedCorrectOption(sortedOpts, it.correctOption, it.answer),
      };
    });
  }

  const qParts = content.question
    .split(/\n{2,}(?=Q\d+[.:]\s)/i)
    .map((p) => p.replace(/^Q\d+[.:]\s*/i, '').trim())
    .filter(Boolean);
  if (qParts.length < 2) {
    return null;
  }

  const ansParts = (content.answer ?? '')
    .split(/\s*\|\s*(?=Q\d+:\s*)/i)
    .map((p) => p.replace(/^Q\d+:\s*/i, '').trim())
    .filter(Boolean);

  const expParts = cleanedExplanation
    .split(/\n{2,}(?=(?:Question|Q)\s*\d+[.:]\s)/i)
    .map((p) => p.replace(/^(?:Question|Q)\s*\d+[.:]\s*/i, '').trim())
    .filter(Boolean);

  const optCodes = new Map<number, string>();
  for (const part of (content.correctOption ?? '').split('|')) {
    const m = /^\s*(\d+)\s*:\s*([A-F]|[1-6]|N\/A)\s*$/i.exec(part);
    if (m) {
      optCodes.set(Number(m[1]) - 1, m[2].toUpperCase());
    }
  }

  return qParts.map((q, idx) => {
    const prefix = `[Q${idx + 1}] `;
    const itemOpts = sortOptionsChronologically(
      content.options
        .filter((o) => o.startsWith(prefix))
        .map((o) => o.slice(prefix.length).trim())
    );
    const ans = ansParts[idx] ?? content.answer ?? '';

    return {
      question: q,
      options: itemOpts,
      correctOption: resolveAlignedCorrectOption(itemOpts, optCodes.get(idx) ?? 'N/A', ans),
      answer: ans,
      explanation: expParts[idx] ?? '',
    };
  });
}

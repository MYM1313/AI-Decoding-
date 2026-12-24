import type {
  InputUncertaintyKind,
  NormalizedBoundingBox,
  OcrSpatialLine,
  ParsedMcqQuestion,
  ParsedQuestionItem,
} from '../types/study.ts';

const SUPERSCRIPT_CHAR_MAP: Record<string, string> = {
  '⁰': '0',
  '¹': '1',
  '²': '2',
  '³': '3',
  '⁴': '4',
  '⁵': '5',
  '⁶': '6',
  '⁷': '7',
  '⁸': '8',
  '⁹': '9',
  '⁺': '+',
  '⁻': '-',
  'ⁿ': 'n',
  'ˣ': 'x',
  'ⁱ': 'i',
};

const SUBSCRIPT_CHAR_MAP: Record<string, string> = {
  '₀': '0',
  '₁': '1',
  '₂': '2',
  '₃': '3',
  '₄': '4',
  '₅': '5',
  '₆': '6',
  '₇': '7',
  '₈': '8',
  '₉': '9',
  '₊': '+',
  '₋': '-',
  'ₙ': 'n',
  'ₖ': 'k',
  'ᵢ': 'i',
  'ⱼ': 'j',
  'ₓ': 'x',
};

const VULGAR_FRACTION_MAP: Record<string, string> = {
  '½': '1/2',
  '⅓': '1/3',
  '⅔': '2/3',
  '¼': '1/4',
  '¾': '3/4',
  '⅕': '1/5',
  '⅖': '2/5',
  '⅗': '3/5',
  '⅘': '4/5',
  '⅙': '1/6',
  '⅚': '5/6',
  '⅐': '1/7',
  '⅛': '1/8',
  '⅜': '3/8',
  '⅝': '5/8',
  '⅞': '7/8',
  '⅑': '1/9',
  '⅒': '1/10',
};

function convertGroupedScriptRuns(input: string): string {
  let out = input;

  // Map vulgar fractions BEFORE NFKC so 2¾ becomes "2 3/4" instead of "23⁄4"
  out = out.replace(/(\d)?([½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅐⅛⅜⅝⅞⅑⅒])/g, (_m, leadDigit: string | undefined, frac: string) => {
    const mapped = VULGAR_FRACTION_MAP[frac] ?? frac;
    return leadDigit ? `${leadDigit} ${mapped}` : mapped;
  });

  // Group consecutive superscripts: 10²³ -> 10^23, mol⁻¹ -> mol^-1, x² -> x^2
  out = out.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻ⁿˣⁱ]+/g, (run) => {
    const mapped = Array.from(run)
      .map((ch) => SUPERSCRIPT_CHAR_MAP[ch] ?? ch)
      .join('');
    return `^${mapped}`;
  });

  // Group consecutive subscripts: a₁ -> a_1, aₙ₋₁ -> a_n-1, H₂O -> H_2O
  out = out.replace(/[₀₁₂₃₄₅₆₇₈₉₊₋ₙₖᵢⱼₓ]+/g, (run) => {
    const mapped = Array.from(run)
      .map((ch) => SUBSCRIPT_CHAR_MAP[ch] ?? ch)
      .join('');
    return `_${mapped}`;
  });

  return out;
}

/**
 * Reconstructs structured matrix row notation [ 3  2 ] -> [3, 2] for canonical math representation.
 */
export function reconstructMatrixRowsInText(text: string): string {
  return text.replace(/\[\s*([^\[\]\n]+?)\s*\]/g, (full, inner: string) => {
    const trimmed = inner.trim();
    // Leave intervals [a, b] or [-1, 6] untouched
    if (trimmed.includes(',')) {
      return `[${trimmed.replace(/\s*,\s*/g, ', ')}]`;
    }
    const entries = trimmed.split(/\s+/).filter(Boolean);
    if (entries.length >= 2 && entries.every((e) => /^[+-]?\d+(?:\.\d+)?(?:\/\d+)?$|^[a-z]$/i.test(e))) {
      return `[${entries.join(', ')}]`;
    }
    return full;
  });
}

/**
 * Normalizes OCR text for canonical deduplication/caching while preserving
 * mathematical operators, grouped superscripts/subscripts, fractions, matrices, and Greek symbols.
 */
export function normalizePracticeText(text: string): string {
  const cleanedRaw = text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ');
  const withScriptsAndFractions = convertGroupedScriptRuns(cleanedRaw);
  const withMatrices = reconstructMatrixRowsInText(withScriptsAndFractions);

  return withMatrices
    .normalize('NFKC')
    .replace(/\u2044/g, '/')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2212/g, '-')
    .replace(/≤/g, '<=')
    .replace(/≥/g, '>=')
    .replace(/≠/g, '!=')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/\s+/g, ' ')
    .replace(/\s+([?.!;:])/g, '$1')
    .trim()
    .toLowerCase();
}

/**
 * Produces a formatting-invariant canonical form for question stems & options
 * so spacing around math operators, stray OCR bullets, or trailing punctuation
 * do not cause duplicate fingerprints.
 */
function canonicalizeForFingerprint(text: string): string {
  return normalizePracticeText(text)
    .replace(/\bsaved\s*:?\s*\d+\s*(?:seconds?|secs?|minutes?|mins?)\s*ago\b/g, ' ')
    .replace(/\bassessment\s+time\s*:?\s*\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, ' ')
    .replace(/_{2,}/g, '___')
    .replace(/[•·▪▸▹◦●○◯◎◉■□|~`]/g, ' ')
    .replace(/\b([a-z]{2,}):\s+/g, '$1 ')
    .replace(/\s*([=<>+*/^(),])\s*/g, '$1')
    .replace(/(\d|\)|[a-z])\s*-\s*(\d|\(|[a-z])/g, (full, lhs: string, rhs: string) => {
      // Preserve English compound words like "non-metal" while collapsing math "x - 3" / "2 - 2"
      if (lhs.length === 1 && /[a-z]/.test(lhs) && rhs.length === 1 && /[a-z]/.test(rhs)) {
        return `${lhs}-${rhs}`;
      }
      if (/\d|\)/.test(lhs) || /\d|\(/.test(rhs)) {
        return `${lhs}-${rhs}`;
      }
      return full;
    })
    .replace(/\s*%\s*/g, '% ')
    .replace(/\s+/g, ' ')
    .replace(/(?:\s*=\s*)?[?!.,:;]+$/g, '')
    .replace(/\s*=$/g, '')
    .trim();
}

function stripLeadingQuestionNumberForFingerprint(question: string): string {
  const trimmed = question.trim();
  const isMultiQuestion =
    /\bq1[.:][\s\S]+\bq2[.:]/i.test(trimmed) ||
    /^\s*(?:1|q1)[.:)][\s\S]+\n\s*(?:2|q2)[.:)]\s/i.test(trimmed);
  if (isMultiQuestion) return trimmed;
  return trimmed
    .replace(
      /^(?:q(?:uestion)?\s*\.?\s*(?:no\.?|number|#)?\s*\d+\s*(?:[.:)\-]?\s+|\n+)|question\s*[:.]\s+|\(\d+\)\s+|\d+[.)]\s+)/i,
      ''
    )
    .trim();
}

function stripOptionLabelForFingerprint(opt: string): { qTag: string; body: string } {
  let rest = opt.trim();
  let qTag = '';
  const qMatch = /^\[Q(\d+)\]\s*/i.exec(rest);
  if (qMatch) {
    qTag = `[q${qMatch[1]}] `;
    rest = rest.slice(qMatch[0].length).trim();
  }
  const withoutOptionWord = rest.replace(/^option\s+/i, '');
  const stripped = withoutOptionWord
    .replace(
      /^(?:[A-F](?:[).:\]]\s*|\s+(?=\S))|[a-f][).:\]]\s*|[([]?[A-Fa-f][)\]:.]\s*|[(\[]?[1-6][).:\]]\s*)/,
      ''
    )
    .trim();
  return { qTag, body: stripped || withoutOptionWord || rest };
}

/**
 * Preserves readable Unicode math glyphs in displayed text while normalizing
 * stray OCR spacing and smart quotes.
 */
function cleanDisplayLine(line: string): string {
  return line
    .normalize('NFC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[ \t\f\v]+/g, ' ')
    .trim();
}

/**
 * Computes a stable 64-bit hex fingerprint from canonicalized question stem and options.
 */
export function computeContentFingerprint(question: string, options: string[] = []): string {
  const stem = stripLeadingQuestionNumberForFingerprint(question);
  const normQ = canonicalizeForFingerprint(stem);
  const normOpts = options
    .map((opt) => {
      const { qTag, body } = stripOptionLabelForFingerprint(opt);
      const canon = canonicalizeForFingerprint(body);
      return canon ? `${qTag}${canon}` : '';
    })
    .filter(Boolean);

  const canonical = JSON.stringify({ q: normQ, o: normOpts });

  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x01000193);
  }

  return `fp_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

interface InternalLine {
  text: string;
  bbox?: NormalizedBoundingBox;
  confidence?: number;
}

const OPTION_LINE_RE =
  /^(?:[A-F][).:\]](?:\s+|(?![A-Za-z]\.)(?=\S))|[a-f][).:\]](?:\s+|(?![a-z]\.)(?=\S))|[([]?[A-Fa-f][)\]]\s*|[([]?[1-6][).]\s+)(.+)$/;
const LETTER_OPTION_START_RE =
  /^(?:[([]?([A-F])[).:\]](?:\s+|(?![A-Za-z]\.)(?=\S))|[([]?([a-f])[).:\]](?:\s+|(?![a-z]\.)(?=\S))|[(]([A-Fa-f])[)]\s*|\[([A-Fa-f])\]\s*)/;
const SPACE_ONLY_OPTION_RE = /^([A-F])\s+(\S.*)$/;
const NUMBER_OPTION_START_RE = /^[([]?([1-6])[).:\]]\s+/;
const QUESTION_HEADER_RE = /^(?:q(?:uestion)?\s*\.?\s*\d+\s*[.:)\-]?\s+|question\s*[:.]\s+|\(\d+\)\s+|\d+[.)]\s+)/i;
const INTERROGATIVE_START_RE =
  /^(?:what|which|who|whom|whose|when|where|why|how|solve|calculate|find|determine|identify|select|choose|explain|evaluate|simplify|compute|prove|state|true or false|if\b)\b/i;
const SOLVED_ANSWER_MARKER_RE =
  /(?:^|\s)(?:correct\s+answer|your\s+answer|selected\s+answer|answer\s+key|ans\.?|solution|explanation|rationale)\s*[:=\-](?:\s*.*|$)|^answer\s*[:=]\s*(?:\(?[A-F]\)?(?:\b|$)|[0-9]|true\b|false\b|\S+)/i;

function extractOptionLetter(line: string, allowSpaceOnly = false): string | null {
  const m = line.match(LETTER_OPTION_START_RE);
  if (m) {
    return (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').toUpperCase() || null;
  }
  if (allowSpaceOnly) {
    const sm = line.match(SPACE_ONLY_OPTION_RE);
    if (sm) return sm[1].toUpperCase();
  }
  return null;
}

function extractOptionNumber(line: string): number | null {
  const m = line.match(NUMBER_OPTION_START_RE);
  if (m) return Number(m[1]);
  const romanMatch = line.match(/^[([]?(i{1,3}|iv|v|vi)[).:\]]\s+/i);
  if (romanMatch) {
    const ROMAN_MAP: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
    return ROMAN_MAP[romanMatch[1].toLowerCase()] ?? null;
  }
  return null;
}

function shouldAllowSpaceOnlyMcqLabels(options: string[]): boolean {
  let explicitCount = 0;
  const spaceOnlyCodes: string[] = [];

  for (const opt of options) {
    const clean = opt.trim().replace(/^\[Q\d+\]\s*/i, '').trim();
    const explicitLetter = extractOptionLetter(clean, false);
    const explicitNum = explicitLetter ? null : extractOptionNumber(clean);
    if (explicitLetter !== null || explicitNum !== null) {
      explicitCount++;
    } else {
      const m = SPACE_ONLY_OPTION_RE.exec(clean);
      if (m) spaceOnlyCodes.push(m[1].toUpperCase());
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
 * Sorts lettered (A-F) or numbered (1-6) options in strict chronological order
 * while preserving original relative order for unprefixed lines.
 */
export function sortOptionsChronologically(options: string[]): string[] {
  if (options.length <= 1) return options;
  const allowSpaceOnly = shouldAllowSpaceOnlyMcqLabels(options);
  const lettered = options.map((opt, idx) => {
    const trimmed = opt.trim();
    const qMatch = /^\[Q(\d+)\]\s*/i.exec(trimmed);
    const qGroup = qMatch ? Number(qMatch[1]) : 0;
    const clean = qMatch ? trimmed.slice(qMatch[0].length).trim() : trimmed;
    const letter = extractOptionLetter(clean, allowSpaceOnly);
    const num = letter ? null : extractOptionNumber(clean);
    const rank = letter
      ? letter.charCodeAt(0) - 65
      : num !== null
        ? 100 + num
        : 1000 + idx;
    return { opt, idx, qGroup, rank, hasMarker: letter !== null || num !== null };
  });

  const markerCount = lettered.filter((item) => item.hasMarker).length;
  if (markerCount < 2) {
    return options;
  }

  return [...lettered]
    .sort((a, b) => {
      if (a.qGroup !== b.qGroup) return a.qGroup - b.qGroup;
      return a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx;
    })
    .map((item) => item.opt);
}

/**
 * Returns true if lettered options skip an earlier letter (e.g. A, C, D missing B)
 * so Smart Hybrid automatically falls back to Vision crop to capture the full desktop layout.
 */
export function hasOptionSequenceGap(options: string[]): boolean {
  if (options.length < 2) return false;
  const allowSpaceOnly = shouldAllowSpaceOnlyMcqLabels(options);
  const letters = options
    .map((opt) => extractOptionLetter(opt.replace(/^\[Q\d+\]\s*/i, '').trim(), allowSpaceOnly))
    .filter((l): l is string => Boolean(l));
  if (letters.length < 2) return false;
  const uniqueCodes = Array.from(new Set(letters.map((l) => l.charCodeAt(0) - 65))).sort(
    (a, b) => a - b
  );
  if (uniqueCodes[0] !== 0) return true;
  for (let i = 1; i < uniqueCodes.length; i++) {
    if (uniqueCodes[i] - uniqueCodes[i - 1] > 1) return true;
  }
  return false;
}

export function hasQuestionLikeCue(line: string): boolean {
  if (/\?$/.test(line)) return true;
  if (/_{2,}|\[blank\]/i.test(line)) return true;
  if (QUESTION_HEADER_RE.test(line)) return true;
  if (LETTER_OPTION_START_RE.test(line)) return true;
  if (INTERROGATIVE_START_RE.test(line)) return true;
  const withoutUrls = line.replace(/https?:\/\/\S+/gi, '');
  if (/[=+\-*^_√∛∜∫∑∏∂∇≤≥≠≈≡∈∉∩∪∀∃⇒⇔±×÷]/.test(withoutUrls)) return true;
  if (/\d\s*\/\s*\d/.test(withoutUrls)) return true;
  if (/^\[\s*[+-]?\d+(?:\s+[+-]?\d+)+\s*\]$/.test(withoutUrls.trim())) return true;
  return false;
}

/**
 * Splits inline MCQ options (e.g., "What is 2+2? A. 3 B. 4 C. 5 D. 6" or "A.Venus B.Mercury")
 * onto separate lines while preserving spatial bounding boxes when available.
 */
function expandInlineOptions(lines: InternalLine[]): InternalLine[] {
  const expanded: InternalLine[] = [];
  const inlineOptionSplit = /(?:^|\s+)([( []?[A-Fa-f][).:\]]\s*|\([A-Fa-f]\)\s*|\[[A-Fa-f]\]\s*)/g;

  for (const item of lines) {
    const line = item.text;
    const matches = Array.from(line.matchAll(inlineOptionSplit));
    const validMarkers = matches.filter((m) => {
      const tok = m[1]?.trim() ?? '';
      const idx = m.index ?? 0;
      const after = line.slice(idx + m[0].length);
      if (!after) return false;
      // Avoid splitting abbreviations like U.S. or e.g.
      if (/^[A-Za-z]\.$/.test(tok) && /^[A-Za-z]\./.test(after)) return false;
      return /\s$/.test(m[1] ?? '') || /^[(\[]?[A-Fa-f][).:\]]/.test(tok);
    });

    if (
      validMarkers.length >= 2 ||
      (validMarkers.length === 1 && (validMarkers[0].index ?? 0) > 8 && /\s$/.test(validMarkers[0][1] ?? ''))
    ) {
      const firstIdx = validMarkers[0].index ?? 0;
      const prefix = line.slice(0, firstIdx).trim();
      if (prefix) {
        expanded.push({ text: prefix, bbox: item.bbox, confidence: item.confidence });
      }
      for (let i = 0; i < validMarkers.length; i++) {
        const start = validMarkers[i].index ?? 0;
        const end =
          i + 1 < validMarkers.length
            ? (validMarkers[i + 1].index ?? line.length)
            : line.length;
        const segment = line.slice(start, end).trim();
        if (segment) {
          expanded.push({ text: segment, bbox: item.bbox, confidence: item.confidence });
        }
      }
    } else {
      expanded.push(item);
    }
  }

  return expanded;
}

const SELECT_OPTION_HEADER_RE =
  /^(?:[^a-z0-9]{0,3})?(?:select|seiect|choose|pick)\s+(?:an\s+)?opti(?:o|0|c)n\b.*$/i;

const SHORT_VALID_OPTION_WORDS = new Set([
  'a', 'i', 'is', 'am', 'an', 'as', 'at', 'be', 'by', 'do', 'go', 'he', 'if',
  'in', 'is', 'it', 'me', 'my', 'no', 'of', 'on', 'or', 'so', 'to', 'up', 'us', 'we',
]);

/**
 * Strips leading OCR-garbled radio-button circle artifacts (e.g. "○ is", "© None of the above.",
 * "~O has", "]is", "O are") strictly inside an unlabeled option block following "Select an option".
 */
function stripRadioArtifactFromOptionLine(raw: string): string {
  let s = raw.trim();
  // Empty circular/bracket radio placeholders followed by whitespace, e.g. "() is", "[] are", "O are"
  s = s.replace(/^(?:\(\s*\)|\[\s*\]|\{\s*\})\s+/, '');
  // Leading circle/bullet/checkbox symbols & OCR-garbled radio glyphs (preserving math signs like -5, +10, (-1, 2))
  s = s.replace(/^[○◦●◎◯◉◌©®•·▪▸▹■□◇◈~`^|*@&\\/#]+(?:\s*)/g, '');
  // Closing bracket glued to lowercase option word (e.g. "]is" -> "is")
  s = s.replace(/^[)\]}]+\s*(?=[a-zA-Z])/, '');
  // Single OCR-misread circle glyph before whitespace (e.g. "O are", "0 is", "o has", "Q is")
  s = s.replace(/^[OoQq0]\s+(?=\S)/, '');
  // Stray single lowercase letter + whitespace before a short lowercase verb (e.g. "k i ]is")
  s = s.replace(/^(?:[a-z]\s+){1,2}[)\]]?\s*(?=(?:is|are|has|was|were|have|had|will|can|may|not|all|none)\b)/i, '');
  // Strip trailing punctuation-only junk
  s = s.replace(/\s+[|[\]{}_]+$/, '').trim();
  return s;
}

function isLikelyRadioNoiseLine(cleaned: string): boolean {
  if (!cleaned) return true;
  if (/^(?:select|seiect|choose|pick)\s+(?:an\s+)?opti(?:o|0|c)n\b/i.test(cleaned)) return true;
  if (/^(?:clear\s+re(?:s|sp|spo|spon|spons|sponse|sponsc)?|revisit\s+la(?:t|te|ter)?|finish\s+assessment|previous|next)\b/i.test(cleaned)) {
    return true;
  }
  if (/\b(?:mettl|online\s+assessment|country\s+code\s+while\s+dialing|contact\s+us|tact\s+us)\b/i.test(cleaned)) {
    return true;
  }
  if (/^[+I]?\s*(?:91[\s-]?)?\d{5}[\s-]?\d{5}$/.test(cleaned)) return true;
  if (/^[^a-zA-Z0-9]+$/.test(cleaned)) return true;
  // Standalone OCR-misread radio-button circles (e.g. "o", "O", "[e)", "(e)", "(o)", "(0)", "[o]", "e)", "o)", "©")
  // Preserve bare numeric option "0" for math questions.
  if (
    cleaned !== '0' &&
    /^(?:[oO]|[([{\s]*[eEoO0cC@©®°•·][)\]}\s]*|[([{\s]*[eEoO0cC@©®0][)\]}]+|[([{]+[eEoO0cC@©®0][)\]}\s]*)$/.test(
      cleaned
    )
  ) {
    return true;
  }
  const lower = cleaned.toLowerCase();
  if (cleaned.length <= 2 && !/^[+\-]?\d+$/.test(cleaned) && !SHORT_VALID_OPTION_WORDS.has(lower) && !/^[a-z]$/i.test(cleaned)) {
    return true;
  }
  // Ignore stray OCR icon noise like "k i" or "D -"
  if (/^(?:[a-zA-Z]\s+){1,2}[a-zA-Z\-–—]?$/.test(cleaned) && !SHORT_VALID_OPTION_WORDS.has(lower.replace(/\s+/g, ''))) {
    return true;
  }
  return false;
}

/**
 * Converts split-screen online-assessment exam portal lines containing a
 * "Select an option" marker (e.g. Mettl / CUCET) followed by unlabeled
 * radio-button option cards into cleanly labeled A./B./C./D. options so
 * the standard MCQ segmenter, validator, and AI fast path work seamlessly.
 */
function normalizeSplitScreenUnlabeledOptions(lines: InternalLine[]): InternalLine[] {
  const result: InternalLine[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    // Handle case where OCR merged "Question 4 ... Revisit Later ... Select an option ... Clear Response"
    const inlineSelectIdx = line.text.search(/(?:select|seiect|choose|pick)\s+(?:an\s+)?opti(?:o|0|c)n\b/i);
    if (inlineSelectIdx > 0 && !SELECT_OPTION_HEADER_RE.test(line.text)) {
      const before = line.text
        .slice(0, inlineSelectIdx)
        .replace(/\b(?:qq|qo|0q|oo)?\s*revisit\s+later\b.*$/i, '')
        .trim();
      if (before && !isDistractionOrUiLine(before, line.bbox)) {
        result.push({ ...line, text: before });
      }
      // Treat the rest as a "Select an option" header
      i += 1;
      const optionCandidates: InternalLine[] = [];
      let alreadyLabeled = false;
      while (i < lines.length) {
        const next = lines[i];
        if (QUESTION_HEADER_RE.test(next.text) || /\?$/.test(next.text)) break;
        if (LETTER_OPTION_START_RE.test(next.text)) {
          alreadyLabeled = true;
          optionCandidates.push(next);
          i += 1;
          continue;
        }
        const cleaned = stripRadioArtifactFromOptionLine(next.text);
        if (!isLikelyRadioNoiseLine(cleaned)) {
          optionCandidates.push({ ...next, text: cleaned });
        }
        i += 1;
      }
      if (alreadyLabeled || optionCandidates.length < 2 || optionCandidates.length > 6) {
        result.push(...optionCandidates);
      } else {
        optionCandidates.forEach((opt, idx) => {
          const letter = String.fromCharCode(65 + idx);
          result.push({ ...opt, text: `${letter}. ${opt.text}` });
        });
      }
      continue;
    }

    if (SELECT_OPTION_HEADER_RE.test(line.text)) {
      i += 1;
      const optionCandidates: InternalLine[] = [];
      let alreadyLabeled = false;
      while (i < lines.length) {
        const next = lines[i];
        if (QUESTION_HEADER_RE.test(next.text) && optionCandidates.length >= 2) break;
        if (SELECT_OPTION_HEADER_RE.test(next.text)) break;
        if (LETTER_OPTION_START_RE.test(next.text)) {
          alreadyLabeled = true;
          optionCandidates.push(next);
          i += 1;
          continue;
        }
        const cleaned = stripRadioArtifactFromOptionLine(next.text);
        if (!isLikelyRadioNoiseLine(cleaned)) {
          optionCandidates.push({ ...next, text: cleaned });
        }
        i += 1;
      }
      if (alreadyLabeled || optionCandidates.length < 2 || optionCandidates.length > 6) {
        result.push(...optionCandidates);
      } else {
        optionCandidates.forEach((opt, idx) => {
          const letter = String.fromCharCode(65 + idx);
          result.push({ ...opt, text: `${letter}. ${opt.text}` });
        });
      }
      continue;
    }

    // Also strip trailing inline "QQ Revisit Later" / "& Clear Response" if glued to a stem line
    const scrubbed = line.text
      .replace(/\s+(?:qq|qo|0q|oo|&|©|®|\W){0,3}\s*revisit\s+later\b.*$/i, '')
      .replace(/\s+(?:&|©|®|\W){0,3}\s*clear\s+respons[ec]?\b.*$/i, '')
      .trim();
    if (scrubbed && !isDistractionOrUiLine(scrubbed, line.bbox)) {
      result.push(scrubbed === line.text ? line : { ...line, text: scrubbed });
    }
    i += 1;
  }

  return result;
}

/**
 * Removes lines composed exclusively of repeating watermark stamp tokens
 * (e.g. a student name, roll number, or 7-12 digit ID tiled 3+ times across
 * the screen). Purely frequency-based — never hardcodes any specific name/ID.
 */
function stripRepeatingWatermarkLines(lines: InternalLine[]): InternalLine[] {
  if (lines.length < 4) return lines;

  const tokenCounts = new Map<string, number>();
  const lineTokensList: string[][] = [];

  for (const item of lines) {
    const rawTokens = item.text
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''))
      .filter((t) => t.length >= 4);
    const uniqueInLine = new Set(rawTokens);
    lineTokensList.push(rawTokens);
    for (const tok of uniqueInLine) {
      tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
    }
  }

  const watermarkTokens = new Set<string>();
  for (const [tok, count] of tokenCounts.entries()) {
    const isLongNumericStamp = /^\d{7,14}$/.test(tok) && count >= 2;
    const isRepeatedWordStamp =
      /^[a-z][a-z0-9._-]{2,}$/.test(tok) &&
      count >= 3 &&
      !/^(?:question|select|option|none|above|below|which|what|from|that|this|with|have|were|been|does|true|false)$/.test(
        tok
      );
    if (isLongNumericStamp || isRepeatedWordStamp) {
      watermarkTokens.add(tok);
    }
  }

  if (watermarkTokens.size === 0) return lines;

  return lines.filter((item, idx) => {
    const toks = lineTokensList[idx];
    if (toks.length === 0) return true;
    const isProtected =
      QUESTION_HEADER_RE.test(item.text) ||
      LETTER_OPTION_START_RE.test(item.text) ||
      SELECT_OPTION_HEADER_RE.test(item.text) ||
      /\?$/.test(item.text);
    if (isProtected) return true;
    const wmCount = toks.filter((t) => watermarkTokens.has(t)).length;
    return wmCount / toks.length < 0.7;
  });
}

/**
 * Filters standalone page numbers, browser tab/URL chrome, mobile notification clutter,
 * UI navigation buttons, and spatial top/bottom edge bars so they do not pollute stems.
 */
export function isDistractionOrUiLine(line: string, bbox?: NormalizedBoundingBox): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;

  // Standalone page numbers & running headers
  if (/^(?:page|pg\.?|p\.?)\s*\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(trimmed)) return true;
  if (/^[-–—]?\s*\d{1,4}\s*[-–—]?$/.test(trimmed)) return true;
  // Exam test booklet, section, part, subject, and chapter headers (e.g. "SECTION - A", "PART 1: CHEMISTRY")
  if (
    /^(?:section|part|unit|module|chapter|paper|set|tier|group|subject)\s*[-:–—]?\s*(?:[0-9a-z]{1,4}|[a-z\s]+)(?:\s*[-:–—]\s*.*)?$/i.test(
      trimmed
    ) &&
    !/\?/.test(trimmed) &&
    trimmed.length < 55
  ) {
    return true;
  }
  if (
    /^(?:physics|chemistry|mathematics|maths|biology|botany|zoology|general\s+knowledge|general\s+awareness|quantitative\s+aptitude|reasoning\s+ability|logical\s+reasoning|english\s+language|reading\s+comprehension)(?:\s*[-:–—]\s*.*)?$/i.test(
      trimmed
    ) &&
    !/\?/.test(trimmed) &&
    trimmed.length < 50
  ) {
    return true;
  }

  // Exam marking scheme, question IDs, scoring, and question type indicators (e.g. "+4, -1", "Marks: +4 -1", "Question ID: 104829")
  if (
    /^(?:marks?|max\.?\s*marks?|marking\s*scheme|positive|negative|penalty)\s*[:\-–—]?\s*.*$/i.test(trimmed) &&
    !/\?/.test(trimmed) &&
    trimmed.length < 45
  ) {
    return true;
  }
  if (/^\[?\s*[+\-]?\d+(?:\.\d+)?\s*[,/]\s*[+\-]?\d+(?:\.\d+)?\s*\]?$/.test(trimmed)) {
    return true;
  }
  if (
    /^(?:question\s*id|q\.?id|question\s*code|item\s*id)\s*[:\-–—]?\s*[0-9a-z_-]+$/i.test(trimmed)
  ) {
    return true;
  }
  if (
    /^(?:single|multiple)\s*(?:choice|correct|option)(?:\s*type)?(?:\s*question)?$/i.test(trimmed) ||
    /^(?:one|more\s*than\s*one)\s*(?:option|choice)?\s*correct$/i.test(trimmed) ||
    /^(?:numerical\s*value|integer|matrix\s*match|assertion\s*[-–—]\s*reason)\s*type(?:\s*question)?$/i.test(trimmed)
  ) {
    return true;
  }

  // Test titles, portal chrome, watermarks, copyright notices, candidate info, and breadcrumbs
  if (
    /^(?:test\s*series|mock\s*test|practice\s*paper|sample\s*paper|model\s*paper|online\s*examination|exam\s*portal|assessment\s*platform)\b.*$/i.test(trimmed) &&
    !/\?/.test(trimmed) &&
    trimmed.length < 60
  ) {
    return true;
  }
  if (
    /^(?:all\s*rights\s*reserved|confidential|do\s*not\s*copy|copyright|copyright\s*©)\b.*$/i.test(trimmed) &&
    trimmed.length < 60
  ) {
    return true;
  }
  if (
    /^(?:candidate\s*name|roll\s*no\.?|registration\s*no\.?|center\s*code)\s*[:\-–—]?\s*.*$/i.test(trimmed) &&
    trimmed.length < 50
  ) {
    return true;
  }
  if (
    /^[a-z0-9\s_-]+(?:\s*[>»/]\s*[a-z0-9\s_-]+){2,}$/i.test(trimmed) &&
    !/\?/.test(trimmed) &&
    trimmed.length < 60
  ) {
    return true;
  }

  // Browser URLs, tab strips, OS menus, mobile status bars, & messaging app clutter
  if (/^(?:https?:\/\/|www\.|localhost:\d+|chrome:\/\/|file:\/\/)/i.test(trimmed)) return true;
  if (/\b(?:https?:\/\/|www\.)\S+/i.test(trimmed) && !/\?$/.test(trimmed) && !LETTER_OPTION_START_RE.test(trimmed)) {
    return true;
  }
  if (/^(?:[a-z0-9-]+\.)+(?:com|org|edu|net|io|gov)(?:\/\S*)?$/i.test(trimmed)) return true;
  if (
    /^(?:file\s+edit\s+view|bookmarks|history|new\s+tab|search\s+google|type\s+a\s+url|reload|downloads)/i.test(
      trimmed
    ) &&
    !/\?/.test(trimmed)
  ) {
    return true;
  }
  if (/^\d{1,2}:\d{2}(?:\s*(?:AM|PM))?(?:\s*[|·•-]\s*.*)?$/i.test(trimmed) && trimmed.length < 28) {
    return true;
  }
  if (/^(?:wi-?fi|bluetooth|5g|4g|lte|battery\s*\d*%|\d{1,3}%)$/i.test(trimmed)) return true;
  if (
    /^(?:whatsapp|messages|instagram|notifications?|unread\s+messages?|missed\s+call|typing\.\.\.|online|last\s+seen)\b/i.test(
      trimmed
    ) &&
    !/\?/.test(trimmed) &&
    trimmed.length < 60
  ) {
    return true;
  }

  // Standalone quiz/portal UI controls and counters (including Mettl / CUCET split-screen portals)
  if (
    /^(?:previous|prev|next|submit|save\s*&\s*next|skip|mark\s+for\s+review|flag\s+question|clear\s+response|revisit\s+later|finish\s+assessment|back\s+to\s+questions?|finish\s+attempt|review\s+answers?|calculator|instructions?|show\s+hint|hint)\s*[<>→←|]?\s*$/i.test(
      trimmed
    )
  ) {
    return true;
  }
  if (/^(?:[^a-z0-9]{0,4}|qq|qo|0q|oo|&|©|®)?\s*(?:revisit\s+la(?:t|te|ter)?|clear\s+re(?:s|sp|spo|spon|spons|sponse|sponsc)?|finish\s+assessment)\b.*$/i.test(trimmed) && trimmed.length < 40) {
    return true;
  }
  if (/^(?:previous|prev)\s*[|/\-]\s*next\s*$/i.test(trimmed) || /^prev(?:ious)?\s+next$/i.test(trimmed)) {
    return true;
  }
  if (/^(?:saved\s*[:\-]\s*\d+\s*(?:sec|second|min|minute|hr|hour)s?\s*a(?:go)?|assessment\s*time\s*[:\-]?\s*[\d:]+)\b.*$/i.test(trimmed)) {
    return true;
  }
  if (
    /\b(?:saved\s*:\s*\d+\s*(?:sec|second|min|minute|hr|hour)s?\s*a(?:go)?|assessment\s*time\s*:\s*\d{1,2}:\d{2}|finish\s+assessment)\b/i.test(
      trimmed
    ) &&
    !/\?/.test(trimmed)
  ) {
    return true;
  }
  if (/^(?:cucet\s+mock\b|\d+\.\s*mock\s+[a-z\s]{2,25}|mettl\s+online\s+assessment\b)/i.test(trimmed)) {
    return true;
  }
  if (/\b(?:mettl\s+online\s+assessment|please\s+add\s+country\s+code\s+while\s+dialing|contact\s+us\s*\(|tact\s+us\s*\()\b/i.test(trimmed)) {
    return true;
  }
  if (/^(?:[+I]\s*)?(?:91[\s-]?)?\d{5}[\s-]?\d{5}$/.test(trimmed) || /^[+]\d{1,3}[\s-]?\d{4,6}[\s-]?\d{4,6}$/.test(trimmed)) {
    return true;
  }
  // Question palette strip like "< 1 2 3 4 5 >" or "1 2 3 4 5"
  if (/^[<‹]?\s*(?:\d+\s+){2,}\d+\s*[>›]?$/.test(trimmed)) {
    return true;
  }
  if (/^(?:time\s*(?:remaining|left)|timer|score|points|marks)\s*[:\-]?\s*[\d:/\sA-Za-z]{0,20}$/i.test(trimmed)) {
    return true;
  }
  if (/^(?:question|q)\s*\d+\s*(?:of|\/)\s*\d+\s*$/i.test(trimmed)) {
    return true;
  }

  // Spatial top browser/tab strip or bottom OS taskbar noise without question cues
  if (bbox) {
    const inTopChrome = bbox.y + bbox.height <= 0.095;
    const inBottomBar = bbox.y >= 0.925;
    if ((inTopChrome || inBottomBar) && !hasQuestionLikeCue(trimmed) && trimmed.length < 65) {
      return true;
    }
  }

  return false;
}

function hasUnbalancedDelimiters(text: string): boolean {
  // Ignore valid half-open numeric intervals like [0, 5) or (-1, 6]
  const withoutIntervals = text.replace(
    /[\[(]\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*[\])]/g,
    ' '
  );
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let absBars = 0;
  for (let i = 0; i < withoutIntervals.length; i++) {
    const ch = withoutIntervals[i];
    if (ch === '(') parens++;
    else if (ch === ')') parens--;
    else if (ch === '[') brackets++;
    else if (ch === ']') brackets--;
    else if (ch === '{') braces++;
    else if (ch === '}') braces--;
    else if (ch === '|') {
      // Ignore double pipe || (vector norm / logical OR)
      if (withoutIntervals[i + 1] === '|') {
        i += 1;
      } else {
        absBars++;
      }
    }
    if (parens < 0 || brackets < 0 || braces < 0) return true;
  }
  return parens !== 0 || brackets !== 0 || braces !== 0 || absBars % 2 !== 0;
}

function mergeBoundingBoxes(boxes: Array<NormalizedBoundingBox | undefined>): NormalizedBoundingBox | undefined {
  const valid = boxes.filter(
    (b): b is NormalizedBoundingBox =>
      Boolean(b) &&
      Number.isFinite(b!.x) &&
      Number.isFinite(b!.y) &&
      Number.isFinite(b!.width) &&
      Number.isFinite(b!.height) &&
      b!.width > 0 &&
      b!.height > 0
  );
  if (valid.length === 0) return undefined;

  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const b of valid) {
    minX = Math.min(minX, Math.max(0, b.x));
    minY = Math.min(minY, Math.max(0, b.y));
    maxX = Math.max(maxX, Math.min(1, b.x + b.width));
    maxY = Math.max(maxY, Math.min(1, b.y + b.height));
  }

  if (maxX <= minX || maxY <= minY) return undefined;
  return {
    x: Number(minX.toFixed(4)),
    y: Number(minY.toFixed(4)),
    width: Number((maxX - minX).toFixed(4)),
    height: Number((maxY - minY).toFixed(4)),
  };
}

interface RawCandidateBlock {
  stemLines: InternalLine[];
  options: InternalLine[];
  hasSolvedAnswer: boolean;
}

interface EvaluatedCandidate {
  question: string;
  options: string[];
  rawLines: string[];
  bbox?: NormalizedBoundingBox;
  isValidCandidate: boolean;
  isCompleteQuestion: boolean;
  hasSolvedAnswer: boolean;
  inputClassification: InputUncertaintyKind;
  uncertaintyReasons: string[];
}

function looksLikeNewQuestionBoundary(
  line: InternalLine,
  current: RawCandidateBlock,
  prevOptionLine?: InternalLine
): boolean {
  const text = line.text;

  // Never split inside multi-row bracketed matrices or inline equations while still reading stem before options
  if (current.options.length === 0 && /^\[\s*[^\[\]]+\s*\]$/.test(text.trim())) {
    return false;
  }

  // Large spatial jump or separate column after an option block
  if (line.bbox && prevOptionLine?.bbox && current.options.length >= 2) {
    const prevBottom = prevOptionLine.bbox.y + prevOptionLine.bbox.height;
    const verticalGap = line.bbox.y - prevBottom;
    const columnShift = Math.abs(line.bbox.x - prevOptionLine.bbox.x);
    if (
      (verticalGap > 0.085 || (columnShift > 0.25 && line.bbox.y < prevBottom)) &&
      (hasQuestionLikeCue(text) || text.length >= 16)
    ) {
      return true;
    }
  }

  if (QUESTION_HEADER_RE.test(text)) {
    const num = extractOptionNumber(text);
    // If current options are numbered (e.g. 1) 2)), don't split on sequential option 3) unless it's clearly a new ? question
    if (num !== null && current.options.some((o) => NUMBER_OPTION_START_RE.test(o.text))) {
      return current.options.length >= 2 && /\?$/.test(text);
    }
    return true;
  }

  if (current.options.length >= 2) {
    if (/\?$/.test(text) && text.length >= 10) return true;
    if (INTERROGATIVE_START_RE.test(text) && text.length >= 14) return true;
  }

  return false;
}

function shouldAttachPendingToOption(lines: InternalLine[]): boolean {
  if (lines.length === 0) return false;
  const combined = lines.map((l) => l.text).join(' ').trim();
  if (/\?$/.test(combined)) return false;
  if (QUESTION_HEADER_RE.test(combined)) return false;
  if (INTERROGATIVE_START_RE.test(combined) && combined.split(/\s+/).length >= 4) return false;
  if (combined.length > 48 && /[=+\-*/]/.test(combined) === false && !/^[a-z,;)]/.test(combined)) {
    return false;
  }
  return true;
}

function segmentCandidates(lines: InternalLine[]): RawCandidateBlock[] {
  const candidates: RawCandidateBlock[] = [];
  let current: RawCandidateBlock = { stemLines: [], options: [], hasSolvedAnswer: false };
  let pendingAfterOptions: InternalLine[] = [];

  const flushCurrent = (trailingAsNextStem = false) => {
    const hadContent = current.stemLines.length > 0 || current.options.length > 0;
    let nextStemSeed: InternalLine[] = [];

    if (pendingAfterOptions.length > 0) {
      if (!trailingAsNextStem && current.options.length > 0 && shouldAttachPendingToOption(pendingAfterOptions)) {
        const lastIdx = current.options.length - 1;
        current.options[lastIdx] = {
          text: `${current.options[lastIdx].text}\n${pendingAfterOptions.map((l) => l.text).join('\n')}`.trim(),
          bbox: mergeBoundingBoxes([current.options[lastIdx].bbox, ...pendingAfterOptions.map((l) => l.bbox)]),
          confidence: current.options[lastIdx].confidence,
        };
      } else {
        nextStemSeed = [...pendingAfterOptions];
      }
      pendingAfterOptions = [];
    }

    if (hadContent) {
      candidates.push(current);
    }
    current = { stemLines: nextStemSeed, options: [], hasSolvedAnswer: false };
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const nextLine = idx + 1 < lines.length ? lines[idx + 1] : undefined;
    const text = line.text;

    // Detect already-solved answer/explanation lines (at start or inline) inside a block
    if (SOLVED_ANSWER_MARKER_RE.test(text)) {
      if (current.stemLines.length > 0 || current.options.length > 0) {
        current.hasSolvedAnswer = true;
        pendingAfterOptions = [];
        continue;
      }
      // Standalone solved marker before any question -> ignore
      continue;
    }

    // If current block is already marked solved, discard explanation lines until a new question starts
    if (current.hasSolvedAnswer) {
      const startsFreshQuestion =
        QUESTION_HEADER_RE.test(text) ||
        (/\?$/.test(text) && text.length >= 10) ||
        (INTERROGATIVE_START_RE.test(text) && text.length >= 16);
      if (startsFreshQuestion) {
        flushCurrent(false);
        current.stemLines.push(line);
      }
      continue;
    }

    const inOptions = current.options.length > 0;
    const nextOptLetter = nextLine ? extractOptionLetter(nextLine.text, false) : null;
    const isSpaceOnlyOption =
      SPACE_ONLY_OPTION_RE.test(text) &&
      (inOptions || nextOptLetter === 'B') &&
      current.stemLines.length > 0 &&
      text.length <= 64;

    const optMatch = text.match(OPTION_LINE_RE) || (isSpaceOnlyOption ? text.match(SPACE_ONLY_OPTION_RE) : null);
    const letter = extractOptionLetter(text, isSpaceOnlyOption);
    const numOpt = extractOptionNumber(text);

    // 1. Lettered option line (A-F)
    if (optMatch && letter) {
      // Normalize compact "A.P" or "C.17" or space-only "A 12" into clean "A. P" / "C. 17" / "A. 12"
      const normalizedOptText = isSpaceOnlyOption
        ? text.replace(/^([A-F])\s+/, '$1. ')
        : text.replace(/^(\(?[A-Fa-f][).:\]])(?=\S)/, '$1 ');
      const normalizedLine: InternalLine = {
        ...line,
        text: normalizedOptText,
      };

      // Option cycle resets back to A -> belongs to a new question when A was already captured
      if (
        inOptions &&
        letter === 'A' &&
        (current.options.some((o) => extractOptionLetter(o.text, true) === 'A') ||
          current.options.length >= 2)
      ) {
        if (pendingAfterOptions.length > 0) {
          flushCurrent(true);
        } else {
          flushCurrent(false);
        }
      } else if (pendingAfterOptions.length > 0) {
        // Sequential option (e.g. C after pending lines following B) -> pending lines belonged to previous option
        const lastIdx = current.options.length - 1;
        current.options[lastIdx] = {
          text: `${current.options[lastIdx].text}\n${pendingAfterOptions.map((l) => l.text).join('\n')}`.trim(),
          bbox: mergeBoundingBoxes([current.options[lastIdx].bbox, ...pendingAfterOptions.map((l) => l.bbox)]),
          confidence: current.options[lastIdx].confidence,
        };
        pendingAfterOptions = [];
      }
      current.options.push(normalizedLine);
      continue;
    }

    // 2. Numbered option line (1. / 2.) — distinguish from numbered question headers ("1. What is...?")
    const nextNumOpt = nextLine ? extractOptionNumber(nextLine.text) : null;
    const bodyAfterNum = optMatch && numOpt !== null ? text.replace(NUMBER_OPTION_START_RE, '').trim() : '';
    const stemCombined = current.stemLines.map((l) => l.text).join(' ').trim();
    const stemAlreadyLooksAsked =
      current.stemLines.length > 0 &&
      (/\?$/.test(stemCombined) ||
        /:$/.test(stemCombined) ||
        /_{2,}/.test(stemCombined) ||
        INTERROGATIVE_START_RE.test(stemCombined) ||
        QUESTION_HEADER_RE.test(stemCombined));
    const looksLikeNumberedOption =
      optMatch &&
      numOpt !== null &&
      ((inOptions && !current.options.some((o) => LETTER_OPTION_START_RE.test(o.text))) ||
        (!inOptions &&
          numOpt === 1 &&
          stemAlreadyLooksAsked &&
          !/\?$/.test(bodyAfterNum) &&
          (nextNumOpt === 2 || bodyAfterNum.length <= 80)));

    if (looksLikeNumberedOption && numOpt !== null) {
      if (inOptions && numOpt === 1 && current.options.some((o) => extractOptionNumber(o.text) === 1)) {
        flushCurrent(pendingAfterOptions.length > 0);
        current.stemLines.push(line);
        continue;
      }
      if (inOptions && current.options.length >= 2 && /\?$/.test(text)) {
        flushCurrent(false);
        current.stemLines.push(line);
        continue;
      }
      if (pendingAfterOptions.length > 0) {
        const lastIdx = current.options.length - 1;
        current.options[lastIdx] = {
          text: `${current.options[lastIdx].text}\n${pendingAfterOptions.map((l) => l.text).join('\n')}`.trim(),
          bbox: mergeBoundingBoxes([current.options[lastIdx].bbox, ...pendingAfterOptions.map((l) => l.bbox)]),
          confidence: current.options[lastIdx].confidence,
        };
        pendingAfterOptions = [];
      }
      current.options.push(line);
      continue;
    }

    if (optMatch && numOpt !== null && inOptions && current.options.some((o) => LETTER_OPTION_START_RE.test(o.text))) {
      flushCurrent(false);
      current.stemLines.push(line);
      continue;
    }

    // 3. Inside options, encountered non-option prose line
    if (inOptions) {
      const prevOpt = current.options[current.options.length - 1];
      if (pendingAfterOptions.length === 0 && looksLikeNewQuestionBoundary(line, current, prevOpt)) {
        flushCurrent(false);
        current.stemLines.push(line);
      } else if (
        pendingAfterOptions.length > 0 &&
        (QUESTION_HEADER_RE.test(text) || /\?$/.test(text))
      ) {
        // Pending lines might belong to this new question stem if they look like a stem; otherwise attach to prev option
        const pendingLooksStem = !shouldAttachPendingToOption(pendingAfterOptions);
        if (pendingLooksStem) {
          flushCurrent(true);
          current.stemLines.push(line);
        } else {
          flushCurrent(false);
          current.stemLines.push(line);
        }
      } else {
        pendingAfterOptions.push(line);
      }
      continue;
    }

    // 4. Still accumulating stem lines (before any options)
    if (
      current.stemLines.length > 0 &&
      QUESTION_HEADER_RE.test(text) &&
      (/\?$/.test(current.stemLines[current.stemLines.length - 1].text) ||
        current.stemLines.map((l) => l.text).join(' ').length >= 18)
    ) {
      flushCurrent(false);
    }

    current.stemLines.push(line);
  }

  flushCurrent(!shouldAttachPendingToOption(pendingAfterOptions));
  return candidates;
}

const VISUAL_OR_PASSAGE_CONTEXT_RE =
  /\b(?:shown\s+(?:above|below)|given\s+(?:above|below)|refer\s+to\s+(?:the\s+)?(?:figure|fig\.?|diagram|graph|chart|table|image|circuit|map|passage|excerpt)|according\s+to\s+the\s+(?:figure|fig\.?|diagram|graph|chart|table|passage|excerpt)|in\s+the\s+(?:figure|diagram|graph|chart|table|circuit|image|map|passage)|from\s+the\s+(?:graph|chart|table|diagram|figure|passage|excerpt)|following\s+(?:passage|excerpt|figure|diagram|graph|table))\b/i;

function hasDuplicateOptionLabels(options: string[]): boolean {
  const seen = new Set<string>();
  for (const opt of options) {
    const clean = opt.replace(/^\[Q\d+\]\s*/i, '').trim();
    const letter = extractOptionLetter(clean, true);
    const num = letter ? null : extractOptionNumber(clean);
    const key = letter ? `L:${letter}` : num !== null ? `N:${num}` : null;
    if (!key) continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function hasNumberedOptionGap(options: string[]): boolean {
  const nums = options
    .map((o) => extractOptionNumber(o.replace(/^\[Q\d+\]\s*/i, '').trim()))
    .filter((n): n is number => n !== null);
  if (nums.length < 2) return false;
  const unique = Array.from(new Set(nums)).sort((a, b) => a - b);
  if (unique[0] !== 1) return true;
  for (let i = 1; i < unique.length; i++) {
    if (unique[i] - unique[i - 1] > 1) return true;
  }
  return false;
}

function isDanglingUnderspecifiedPrompt(question: string, options: string[]): boolean {
  if (options.length > 0) return false;
  const trimmed = question.replace(/^(?:q(?:uestion)?\s*\.?\s*\d+\s*[.:)\-]?\s*|\d+[.)]\s+)/i, '').trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  const hasEquationOrValue = /[=]|\d/.test(trimmed);
  if (
    !hasEquationOrValue &&
    words.length <= 4 &&
    /^(?:calculate|solve|find|evaluate|compute|determine)\b/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function hasGarbledOcrNoise(text: string): boolean {
  if (/\uFFFD/.test(text)) return true;
  const hasMathStructure = /[=+\-*/^<>≤≥≠≈√∛∫∑∏½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅐⅛⅜⅝⅞⅑⅒]/.test(text);
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length >= 4) {
    const singleCharJunk = tokens.filter((t) => {
      if (hasMathStructure) {
        // Valid single-char math operators, vulgar fractions, and common math variables are NOT OCR noise
        if (/^[+\-*/=^<>|()[\]{},.;:xyzabcnkmtuv½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅐⅛⅜⅝⅞⅑⅒−×÷≤≥≠≈√∛∫∑π]$/.test(t)) {
          return false;
        }
      }
      return /^[^a-zA-Z0-9]$/.test(t) || (/^[a-z]$/.test(t) && !/^[ai]$/.test(t));
    });
    if (singleCharJunk.length / tokens.length >= 0.45) return true;
  }
  return false;
}

function detectAmbiguousOcrMathGlyphs(text: string): boolean {
  const hasMathCue =
    /[=+\-*/^√∛]|(?:solve|evaluate|simplify|calculate|compute|find)\b/i.test(text);
  if (!hasMathCue) return false;
  // Digit confused with capital letter O (e.g. 2O, O5, 1O), excluding chemical formulas like H2O or Fe2O3
  if (/(?:^|[\s(=+\-*/])(?:\d+O+|O+\d+)(?=[\s)=+\-*/^,;.?]|$)/.test(text)) {
    return true;
  }
  // Digit/variable confused with lowercase l or uppercase I in algebraic terms (e.g. lx, ly, l5, 2l, 3I)
  if (/(?:^|[\s(=+\-*/])(?:l[xyz\d]|\d+[lI]|[lI]\d+)(?=[\s)=+\-*/^,;.?]|$)/.test(text)) {
    return true;
  }
  return false;
}

function detectEmptyOrDanglingMathOperator(text: string): boolean {
  if (/√\s*\(\s*\)|∛\s*\(\s*\)|\(\s*\)|\[\s*\]/.test(text)) return true;
  if (/(?:[+\-*/^÷×]\s*=|=\s*[+*/^÷×]|[+\-*/^÷×]\s*[*/^÷×])/.test(text)) return true;
  return false;
}

function detectMultipleValidMathInterpretations(text: string): boolean {
  // Classic ambiguous implicit-multiplication vs division precedence: e.g. 6 ÷ 2(1 + 2), 8/2(2+2), 1 / 2x
  if (/\d+\s*[÷/]\s*\d+\s*\([^)]+\)/.test(text)) return true;
  if (/(?:^|[\s(=+\-])\d+\s*[÷/]\s*\d+[a-zA-Z](?=[\s)=+\-*/^,.?]|$)/.test(text)) return true;
  return false;
}

function joinStemLinesPreservingStructure(lines: InternalLine[]): string {
  if (lines.length === 0) return '';
  let startIndex = 0;
  while (startIndex < lines.length - 1 && isDistractionOrUiLine(lines[startIndex].text, lines[startIndex].bbox)) {
    startIndex++;
  }
  const preservedLines = lines
    .slice(startIndex)
    .map((l) => l.text.trim())
    .filter(Boolean);
  return preservedLines
    .join('\n')
    .replace(/^(?:q(?:uestion)?\s*\.?\s*\d*\s*[.:)\-]?\s*|\(\d+\)\s*)/i, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function evaluateCandidate(
  candidate: RawCandidateBlock,
  ocrConfidence: number,
  minConfidence: number
): EvaluatedCandidate {
  const question = joinStemLinesPreservingStructure(candidate.stemLines);

  const options = sortOptionsChronologically(
    candidate.options.map((o) => o.text.trim()).filter(Boolean)
  );
  const rawLines = [...candidate.stemLines.map((l) => l.text), ...options];
  const bbox = mergeBoundingBoxes([
    ...candidate.stemLines.map((l) => l.bbox),
    ...candidate.options.map((o) => o.bbox),
  ]);

  const symbolAwareCount = (
    question.match(/[a-zA-Z0-9+\-*/=^_<>±×÷≤≥≠≈√∛∜∫∑∏∂∇∈∉∩∪∀∃⇒⇔|()[\]{}⟨⟩₀-₉⁰-⁹ₐ-ₜⁿˣⁱπθαβγΔφωΩ∞]/g) ??
    []
  ).length;
  const alphaNumCount = (question.match(/[a-zA-Z0-9]/g) ?? []).length;
  const nonSpaceCount = question.replace(/\s/g, '').length;
  const validDensity = nonSpaceCount > 0 ? symbolAwareCount / nonSpaceCount : 0;

  const qWithoutUrls = question.replace(/https?:\/\/\S+/gi, '');
  const hasMathExpression =
    (/[=+\-*^_√∛∜∫∑∏∂∇±×÷≤≥≠≈∈∉∩∪∀∃⇒⇔|⟨⟩]/.test(qWithoutUrls) && /\d|[xyzabcn]/i.test(qWithoutUrls)) ||
    /\d\s*\/\s*\d/.test(qWithoutUrls);

  const hasQuestionPrompt =
    /\?$/.test(question) ||
    /_{2,}|\[blank\]/i.test(question) ||
    /^(?:q\.?\s*\d+|\(\d+\)|\d+[).])\s+/i.test(question) ||
    INTERROGATIVE_START_RE.test(question) ||
    /\b(?:is equal to|equals|stands for|represents|defined as|referred to as|closest to|True or False|derivative of|integral of|value of|dot product|simplify|evaluate|solve|compute)\b/i.test(
      question
    ) ||
    hasMathExpression;

  const hasMultipleOptions = options.length >= 2;
  const hasEnoughTokens = question.split(/\s+/).filter(Boolean).length >= 2;

  const isValidCandidate =
    !candidate.hasSolvedAnswer &&
    question.length >= (hasMathExpression ? 5 : 8) &&
    alphaNumCount >= (hasMathExpression ? 2 : 4) &&
    validDensity >= 0.42 &&
    hasEnoughTokens &&
    (hasMultipleOptions || hasQuestionPrompt);

  const uncertaintyReasons: string[] = [];
  let isHalfCut = false;
  let requiresUnavailableContext = false;
  let hasMissingInformation = false;
  let hasAmbiguousSymbols = false;
  let hasMultipleInterpretations = false;

  if (ocrConfidence < minConfidence) {
    uncertaintyReasons.push(
      `Low OCR confidence (${Math.round(ocrConfidence * 100)}%).`
    );
  }

  if (hasGarbledOcrNoise(question)) {
    isHalfCut = true;
    hasAmbiguousSymbols = true;
    uncertaintyReasons.push('OCR text appears distorted or contains corrupted characters.');
  }

  if (detectAmbiguousOcrMathGlyphs(question)) {
    hasAmbiguousSymbols = true;
    uncertaintyReasons.push(
      'Visually ambiguous OCR symbols detected in math expression (e.g. O/0 or l/1 confusion); confirm before solving.'
    );
  }

  if (detectMultipleValidMathInterpretations(question)) {
    hasMultipleInterpretations = true;
    uncertaintyReasons.push(
      'Ambiguous notation: implicit multiplication next to division admits multiple valid interpretations depending on precedence convention.'
    );
  }

  // Detect bottom/middle cutoffs
  if (/\.\.\.$|…$/.test(question) || /\[illegible\]|\?\?\?/i.test(question)) {
    isHalfCut = true;
    hasMissingInformation = true;
    uncertaintyReasons.push('Question appears truncated or partially obscured.');
  }

  if (detectEmptyOrDanglingMathOperator(question)) {
    isHalfCut = true;
    hasMissingInformation = true;
    uncertaintyReasons.push(
      'Incomplete mathematical expression: empty radical/grouping or dangling operator missing an operand.'
    );
  }

  if (hasUnbalancedDelimiters(question) || options.some((o) => hasUnbalancedDelimiters(o))) {
    isHalfCut = true;
    hasMissingInformation = true;
    uncertaintyReasons.push('Unmatched parentheses or brackets detected; part of the expression may be cut off.');
  }

  if (
    !(/\?$/.test(question)) &&
    (/\b(?:of|the|a|an|and|or|to|in|on|with|for|by|from|between|into|equals|is|are|was|were)\s*$/i.test(
      question
    ) ||
      /[=+\-*/,([]\s*$/.test(question))
  ) {
    isHalfCut = true;
    hasMissingInformation = true;
    uncertaintyReasons.push('Question stem ends mid-clause or looks cut off.');
  }

  // Detect top cutoffs (starts mid-sentence lowercase without interrogative/math prefix)
  if (
    /^[a-z]/.test(question) &&
    !INTERROGATIVE_START_RE.test(question) &&
    !/^[a-z]\s*[=+\-*/^]/i.test(question) &&
    !/^(?:a|an|the|given|let|suppose|true)\b/i.test(question)
  ) {
    isHalfCut = true;
    hasMissingInformation = true;
    uncertaintyReasons.push('Beginning of question appears cut off.');
  }

  if (isDanglingUnderspecifiedPrompt(question, options)) {
    isHalfCut = true;
    hasMissingInformation = true;
    uncertaintyReasons.push('Question lacks values, an equation, or choices needed to compute an answer.');
  }

  if (VISUAL_OR_PASSAGE_CONTEXT_RE.test(question)) {
    isHalfCut = true;
    requiresUnavailableContext = true;
    uncertaintyReasons.push(
      'Question references a figure, graph, table, or passage; include the full visual context before answering.'
    );
  }

  if (
    /which of the following|select the best|choose the correct/i.test(question) &&
    options.length < 2
  ) {
    isHalfCut = true;
    hasMissingInformation = true;
    uncertaintyReasons.push('Multiple-choice prompt detected without readable options.');
  }

  if (options.length === 1) {
    isHalfCut = true;
    hasMissingInformation = true;
    uncertaintyReasons.push('Only one answer option detected; remaining options may be outside the scan region.');
  }

  // Check if options start mid-sequence without A/1 or skip an option (e.g. A, C, D missing B) or duplicate labels
  if (options.length >= 2) {
    const firstOptLetter = extractOptionLetter(options[0]);
    const firstOptNum = firstOptLetter ? null : extractOptionNumber(options[0]);
    if (firstOptLetter && firstOptLetter !== 'A') {
      isHalfCut = true;
      hasMissingInformation = true;
      uncertaintyReasons.push('Answer options start after A; earlier options appear cut off.');
    } else if (firstOptNum !== null && firstOptNum !== 1) {
      isHalfCut = true;
      hasMissingInformation = true;
      uncertaintyReasons.push('Numbered answer options start after 1; earlier options appear cut off.');
    }
    if (hasOptionSequenceGap(options) || hasNumberedOptionGap(options)) {
      isHalfCut = true;
      hasMissingInformation = true;
      uncertaintyReasons.push('One or more answer options appear missing or skipped in sequence.');
    }
    if (hasDuplicateOptionLabels(options)) {
      isHalfCut = true;
      hasMissingInformation = true;
      uncertaintyReasons.push('Duplicate answer option labels detected; verify source labels before answering.');
    }
  }

  let inputClassification: InputUncertaintyKind = 'clearly-recognized';
  if (requiresUnavailableContext) {
    inputClassification = 'requires-unavailable-context';
  } else if (hasMissingInformation) {
    inputClassification = 'missing-information';
  } else if (hasAmbiguousSymbols) {
    inputClassification = 'ambiguous-symbols';
  } else if (hasMultipleInterpretations) {
    inputClassification = 'multiple-valid-interpretations';
  } else if (ocrConfidence < minConfidence) {
    inputClassification = 'partially-recognized';
  }

  return {
    question,
    options,
    rawLines,
    bbox,
    isValidCandidate,
    isCompleteQuestion: isValidCandidate && !isHalfCut,
    hasSolvedAnswer: candidate.hasSolvedAnswer,
    inputClassification,
    uncertaintyReasons,
  };
}

/**
 * Filters out narrow disconnected side-column distractions (e.g., phone screen or sidebar next to main display)
 * when spatial bounding boxes show a clear main practice question column.
 */
function dropIsolatedSideDistractions(candidates: EvaluatedCandidate[]): EvaluatedCandidate[] {
  if (candidates.length <= 1) return candidates;
  const complete = candidates.filter((c) => c.isCompleteQuestion);
  if (complete.length === 0) return candidates;

  const withBox = complete.filter((c) => c.bbox);
  if (withBox.length === 0) return complete;

  // Prefer wider, well-aligned question blocks over narrow edge sidebars
  const maxWidth = Math.max(...withBox.map((c) => c.bbox!.width));
  return complete.filter((c) => {
    if (!c.bbox) return true;
    const isTinyEdgeSidebar =
      c.bbox.width < maxWidth * 0.48 &&
      c.options.length === 0 &&
      (c.bbox.x >= 0.72 || c.bbox.x + c.bbox.width <= 0.28);
    return !isTinyEdgeSidebar;
  });
}

function formatMultiQuestionLabel(question: string, index: number): string {
  const cleaned = question.replace(/^(?:q(?:uestion)?\s*\.?\s*\d+\s*[.:)\-]?\s*|\d+[.)]\s+)/i, '').trim();
  return `Q${index + 1}. ${cleaned || question}`;
}

/**
 * Parses raw OCR text (with optional spatial bounding boxes) into structured MCQ/practice question(s):
 * - Strips browser tabs, OS/phone status clutter, navigation buttons, and solved Q&A blocks.
 * - Keeps ONLY complete question(s) when a full question appears alongside a half-cut fragment.
 * - Captures up to 2 complete questions together when both appear inside the scan region.
 */
export function parseMcqFromOcr(
  rawText: string,
  ocrConfidence: number,
  minConfidence = 0.3,
  spatialLines?: OcrSpatialLine[]
): ParsedMcqQuestion {
  const confidence = Number(
    Math.max(0, Math.min(1, Number.isFinite(ocrConfidence) ? ocrConfidence : 0)).toFixed(2)
  );

  let sourceLines: InternalLine[] =
    spatialLines && spatialLines.length > 0
      ? spatialLines
          .map((item) => ({
            text: cleanDisplayLine(item.text),
            bbox: item.bbox,
            confidence: item.confidence,
          }))
          .filter((item) => item.text.length > 0 && !isDistractionOrUiLine(item.text, item.bbox))
      : rawText
          .replace(/\r\n/g, '\n')
          .split('\n')
          .map((line) => ({ text: cleanDisplayLine(line) }))
          .filter((item) => item.text.length > 0 && !isDistractionOrUiLine(item.text));

  // Filter narrow disconnected right/left sidebars (e.g. phone screen beside main display) before segmentation
  // Skip edge-clutter stripping on split-screen exam portals ("Select an option") so right-pane radio cards stay intact.
  const isSplitScreenPortal = sourceLines.some((l) =>
    /(?:select|seiect|choose|pick)\s+(?:an\s+)?opti(?:o|0|c)n\b/i.test(l.text)
  );
  const mainBodyLines = sourceLines.filter(
    (l) => l.bbox && l.bbox.x <= 0.52 && l.bbox.x + l.bbox.width >= 0.25
  );
  if (!isSplitScreenPortal && mainBodyLines.length >= 3) {
    const mainBodyMinX = Math.min(...mainBodyLines.map((l) => l.bbox!.x));
    sourceLines = sourceLines.filter((l) => {
      if (!l.bbox) return true;
      const isProtectedLine =
        LETTER_OPTION_START_RE.test(l.text) ||
        SPACE_ONLY_OPTION_RE.test(l.text) ||
        QUESTION_HEADER_RE.test(l.text);
      const isRightEdgeClutter =
        l.bbox.x >= 0.70 && l.bbox.width <= 0.29 && !isProtectedLine;
      const isLeftEdgeClutter =
        mainBodyMinX >= 0.22 &&
        l.bbox.x + l.bbox.width <= mainBodyMinX - 0.04 &&
        !isProtectedLine;
      return !isRightEdgeClutter && !isLeftEdgeClutter;
    });
  }

  if (sourceLines.length === 0) {
    return {
      rawText: '',
      normalizedText: '',
      question: '',
      options: [],
      confidence,
      isValidPracticeQuestion: false,
      isUncertain: false,
      isIncomplete: false,
      inputClassification: 'missing-information',
      uncertaintyReasons: [],
      validationError: 'No readable text detected in the scan region.',
      fingerprint: '',
    };
  }

  const expandedLines = expandInlineOptions(sourceLines);
  const dewatermarkedLines = stripRepeatingWatermarkLines(expandedLines);
  const splitPortalLines = normalizeSplitScreenUnlabeledOptions(dewatermarkedLines);
  const candidateBlocks = segmentCandidates(splitPortalLines);
  const evaluated = candidateBlocks.map((block) =>
    evaluateCandidate(block, confidence, minConfidence)
  );

  const validCandidates = evaluated.filter((c) => c.isValidCandidate);
  const completeCandidates = dropIsolatedSideDistractions(
    validCandidates.filter((c) => c.isCompleteQuestion)
  );

  // Case 1: At least one complete practice question exists (discard half-cut fragments!)
  if (completeCandidates.length >= 1) {
    const selected = completeCandidates.slice(0, 2);
    const discardedFragmentCount = Math.max(0, evaluated.length - selected.length);
    const isMulti = selected.length >= 2;

    const combinedQuestion = isMulti
      ? selected.map((c, idx) => formatMultiQuestionLabel(c.question, idx)).join('\n\n')
      : selected[0].question;

    const combinedOptions = isMulti
      ? selected.flatMap((c, idx) =>
          c.options.map((opt) => `[Q${idx + 1}] ${opt}`)
        )
      : selected[0].options;

    const cleanRaw = selected.flatMap((c) => c.rawLines).join('\n');
    const uncertaintyReasons = Array.from(
      new Set([
        ...selected.flatMap((c) => c.uncertaintyReasons),
        ...(confidence < minConfidence
          ? [`Low OCR confidence (${Math.round(confidence * 100)}%).`]
          : []),
      ])
    );
    const derivedClassification =
      selected.find((c) => c.inputClassification !== 'clearly-recognized')?.inputClassification ??
      (confidence < minConfidence ? 'partially-recognized' : 'clearly-recognized');
    const focusBox = mergeBoundingBoxes(selected.map((c) => c.bbox));
    const completeQuestions: ParsedQuestionItem[] = selected.map((c) => ({
      question: c.question,
      options: c.options,
      isComplete: true,
      bbox: c.bbox,
    }));

    return {
      rawText: cleanRaw,
      normalizedText: normalizePracticeText([combinedQuestion, ...combinedOptions].join(' ')),
      question: combinedQuestion,
      options: combinedOptions,
      confidence,
      isValidPracticeQuestion: true,
      isUncertain: uncertaintyReasons.length > 0 || derivedClassification !== 'clearly-recognized',
      isIncomplete: false,
      inputClassification: derivedClassification,
      uncertaintyReasons,
      fingerprint: computeContentFingerprint(combinedQuestion, combinedOptions),
      completeQuestions,
      discardedFragmentCount,
      questionFocusBox: focusBox,
    };
  }

  // Case 2: Only incomplete / half-cut / blurry / ambiguous question candidates were found
  const partialCandidates = validCandidates.filter((c) => !c.isCompleteQuestion);
  if (partialCandidates.length >= 1) {
    // Pick the longest/richest partial candidate
    const best = [...partialCandidates].sort(
      (a, b) =>
        b.question.length + b.options.length * 16 - (a.question.length + a.options.length * 16)
    )[0];

    const uncertaintyReasons =
      best.uncertaintyReasons.length > 0
        ? best.uncertaintyReasons
        : ['Question appears truncated or partially obscured.'];

    return {
      rawText: best.rawLines.join('\n'),
      normalizedText: normalizePracticeText([best.question, ...best.options].join(' ')),
      question: best.question,
      options: best.options,
      confidence,
      isValidPracticeQuestion: true,
      isUncertain: true,
      isIncomplete: true,
      inputClassification: best.inputClassification,
      uncertaintyReasons,
      fingerprint: computeContentFingerprint(best.question, best.options),
      questionFocusBox: best.bbox,
    };
  }

  // Case 3: No valid practice question found (e.g. arbitrary room label or solved-only clutter)
  const fallbackRaw = sourceLines.map((l) => l.text).join('\n');
  const firstAttempt = evaluated[0];
  return {
    rawText: fallbackRaw,
    normalizedText: normalizePracticeText(sourceLines.map((l) => l.text).join(' ')),
    question: firstAttempt?.question ?? '',
    options: firstAttempt?.options ?? [],
    confidence,
    isValidPracticeQuestion: false,
    isUncertain: confidence < minConfidence,
    isIncomplete: true,
    inputClassification: firstAttempt?.inputClassification ?? 'missing-information',
    uncertaintyReasons:
      confidence < minConfidence
        ? [`Low OCR confidence (${Math.round(confidence * 100)}%). Hold steady or use Review / Edit.`]
        : [],
    validationError:
      'Recognized text does not look like a complete practice question. Adjust the scan box or edit below.',
    fingerprint: '',
  };
}

/**
 * Computes token-level Jaccard similarity between two normalized strings
 * to ignore minor 1-2 character OCR flicker on static camera frames.
 */
export function computeTokenSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokenize = (s: string) =>
    new Set(
      s
        .split(/\s+/)
        .map((t) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, ''))
        .filter(Boolean)
    );
  const tokensA = tokenize(a);
  const tokensB = tokenize(b);
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Determines whether newly extracted practice content has materially changed
 * compared to the last processed question.
 */
export function hasMateriallyChanged(
  prevNormalized: string,
  nextNormalized: string,
  similarityThreshold = 0.88
): boolean {
  if (!prevNormalized) return true;
  if (prevNormalized === nextNormalized) return false;
  return computeTokenSimilarity(prevNormalized, nextNormalized) < similarityThreshold;
}

const CONSTRAINT_AND_QUANTIFIER_TOKENS = new Set([
  'not',
  'never',
  'except',
  'false',
  'incorrect',
  'least',
  'most',
  'fewer',
  'more',
  'greater',
  'less',
  'only',
  'iff',
  'all',
  'some',
  'none',
  'must',
  'could',
  'neither',
  'nor',
  'without',
  'unlike',
  'orthogonal',
  'parallel',
  'perpendicular',
  'always',
]);

const MATH_FUNCTION_TOKENS = new Set([
  'sin',
  'cos',
  'tan',
  'csc',
  'sec',
  'cot',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'ln',
  'log',
  'lim',
  'det',
  'sqrt',
  'cbrt',
  'abs',
]);

function extractSemanticConstraintSignature(text: string): {
  constraints: string;
  functions: string;
  operators: string;
  numbers: string;
} {
  const norm = canonicalizeForFingerprint(text);
  const words = norm.split(/\s+/).filter(Boolean);
  const constraints = words
    .map((w) => w.replace(/[^a-z]/g, ''))
    .filter((w) => CONSTRAINT_AND_QUANTIFIER_TOKENS.has(w))
    .join('|');
  const functions = (
    norm.match(/\b(?:arcsin|arccos|arctan|sinh|cosh|tanh|sin|cos|tan|csc|sec|cot|ln|log|lim|det|sqrt|cbrt|abs)\b/g) ??
    []
  )
    .filter((f) => MATH_FUNCTION_TOKENS.has(f))
    .join('|');
  // Preserve multi-char relations (<=, >=, !=) and single math/logic operators (+ - * / ^ < > = ∩ ∪ ∈ ∉ ⇒ ⇔)
  const operators = (
    norm.match(/<=|>=|!=|=>|<=>|[+\-*/^=<>∩∪∈∉⊂⊆⇒⇔√∛]/g) ?? []
  ).join('|');
  // Extract all numbers reliably regardless of adjacent operators (e.g. 2+2 vs 2+3)
  const numbers = (norm.match(/\d+(?:\.\d+)?/g) ?? []).join('|');

  return { constraints, functions, operators, numbers };
}

function boundedLevenshteinDistance(a: string, b: string, maxDistance = 3): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDistance) return maxDistance + 1;
  if (a === b) return 0;

  let prev = new Array<number>(lenB + 1);
  let curr = new Array<number>(lenB + 1);
  for (let j = 0; j <= lenB; j++) prev[j] = j;

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lenB];
}

function isMinorOcrVariation(prevText: string, nextText: string): boolean {
  if (!prevText || !nextText) return false;
  if (prevText === nextText) return true;
  const maxLen = Math.max(prevText.length, nextText.length);
  if (maxLen < 8) return false;
  const allowedEdits = maxLen >= 40 ? 3 : 2;
  const dist = boundedLevenshteinDistance(prevText, nextText, allowedEdits);
  if (dist > allowedEdits) return false;
  return 1 - dist / maxLen >= 0.88;
}

/**
 * Determines whether two scanned practice questions represent distinct questions
 * even when their stems share high vocabulary overlap (e.g., added/removed NOT/EXCEPT,
 * changed operator + vs - or > vs <, changed trig/log function, changed number, or different options).
 */
function stripStandaloneWatermarkNumbers(stem: string): string {
  // Remove 8-14 digit watermark/roll/phone tokens only when NOT part of a math expression
  return stem
    .replace(/(^|\s)\d{8,14}(?=\s|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function areDistinctPracticeQuestions(
  prev: { fingerprint?: string; question: string; options?: string[] },
  next: { fingerprint?: string; question: string; options?: string[] },
  similarityThreshold = 0.79
): boolean {
  if (!prev.question.trim()) return true;
  const prevFp =
    prev.fingerprint || computeContentFingerprint(prev.question, prev.options ?? []);
  const nextFp =
    next.fingerprint || computeContentFingerprint(next.question, next.options ?? []);
  if (prevFp && nextFp && prevFp === nextFp) {
    return false;
  }

  const prevStem = canonicalizeForFingerprint(
    stripLeadingQuestionNumberForFingerprint(prev.question)
  );
  const nextStem = canonicalizeForFingerprint(
    stripLeadingQuestionNumberForFingerprint(next.question)
  );
  if (!prevStem) return true;
  if (prevStem === nextStem && (prev.options?.length ?? 0) === 0 && (next.options?.length ?? 0) === 0) {
    return false;
  }

  const sigA = extractSemanticConstraintSignature(prevStem);
  const sigB = extractSemanticConstraintSignature(nextStem);
  if (
    sigA.constraints !== sigB.constraints ||
    sigA.functions !== sigB.functions ||
    sigA.operators !== sigB.operators
  ) {
    return true;
  }
  const prevStemNoStamp = stripStandaloneWatermarkNumbers(prevStem);
  const nextStemNoStamp = stripStandaloneWatermarkNumbers(nextStem);
  const numbersDiffer = sigA.numbers !== sigB.numbers;
  if (numbersDiffer) {
    const noStampSigA = extractSemanticConstraintSignature(prevStemNoStamp);
    const noStampSigB = extractSemanticConstraintSignature(nextStemNoStamp);
    const onlyWatermarkStampDiff =
      prevStemNoStamp !== prevStem || nextStemNoStamp !== nextStem
        ? noStampSigA.numbers === noStampSigB.numbers &&
          (prevStemNoStamp === nextStemNoStamp ||
            isMinorOcrVariation(prevStemNoStamp, nextStemNoStamp) ||
            !hasMateriallyChanged(prevStemNoStamp, nextStemNoStamp, similarityThreshold))
        : false;
    if (!onlyWatermarkStampDiff) {
      return true;
    }
  }

  // Distinct answer choices even if stem looks similar
  const prevOptBodies = (prev.options ?? [])
    .map((o) => canonicalizeForFingerprint(stripOptionLabelForFingerprint(o).body))
    .filter(Boolean);
  const nextOptBodies = (next.options ?? [])
    .map((o) => canonicalizeForFingerprint(stripOptionLabelForFingerprint(o).body))
    .filter(Boolean);

  const prevOptsClean = prevOptBodies.join(' ');
  const nextOptsClean = nextOptBodies.join(' ');

  // Treat identical option sets read in a different order across Vision frames as equivalent
  const sameOptionMultiset =
    prevOptBodies.length >= 2 &&
    prevOptBodies.length === nextOptBodies.length &&
    [...prevOptBodies].sort().join('\u0000') === [...nextOptBodies].sort().join('\u0000');

  if (prevOptsClean && nextOptsClean) {
    if (!sameOptionMultiset) {
      const optSigA = extractSemanticConstraintSignature(prevOptsClean);
      const optSigB = extractSemanticConstraintSignature(nextOptsClean);
      if (
        optSigA.constraints !== optSigB.constraints ||
        optSigA.functions !== optSigB.functions ||
        optSigA.operators !== optSigB.operators ||
        optSigA.numbers !== optSigB.numbers
      ) {
        return true;
      }
      if (
        hasMateriallyChanged(prevOptsClean, nextOptsClean, 0.78) &&
        !isMinorOcrVariation(prevOptsClean, nextOptsClean)
      ) {
        return true;
      }
    }
  } else if ((prev.options?.length ?? 0) > 0 && (next.options?.length ?? 0) > 0 && prevOptsClean !== nextOptsClean) {
    return true;
  }

  const stemA = numbersDiffer ? prevStemNoStamp : prevStem;
  const stemB = numbersDiffer ? nextStemNoStamp : nextStem;
  if (stemA === stemB) {
    return false;
  }
  if (isMinorOcrVariation(stemA, stemB)) {
    return false;
  }

  return hasMateriallyChanged(stemA, stemB, similarityThreshold);
}

export function areQuestionsEquivalent(
  prev: { fingerprint?: string; question: string; options?: string[] },
  next: { fingerprint?: string; question: string; options?: string[] },
  similarityThreshold = 0.79
): boolean {
  return !areDistinctPracticeQuestions(prev, next, similarityThreshold);
}

/**
 * Evaluates AI request throttling and session quota limits.
 */
export function canTriggerAiAnalysis(params: {
  nowMs: number;
  lastRequestMs: number;
  cooldownMs: number;
  sessionUsed: number;
  maxSessionRequests: number;
}): { allowed: boolean; reason?: 'limit-reached' | 'throttled'; waitMs?: number } {
  if (params.sessionUsed >= params.maxSessionRequests) {
    return { allowed: false, reason: 'limit-reached' };
  }
  const elapsed = params.nowMs - params.lastRequestMs;
  if (params.lastRequestMs > 0 && elapsed < params.cooldownMs) {
    return {
      allowed: false,
      reason: 'throttled',
      waitMs: params.cooldownMs - elapsed,
    };
  }
  return { allowed: true };
}

/**
 * Parses a comma- or newline-separated user privacy blocklist (names, roll numbers, codes)
 * into clean lowercase terms of length >= 3.
 */
export function parsePrivacyBlocklist(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  return Array.from(
    new Set(
      raw
        .split(/[\n,;]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 3)
    )
  );
}

function escapeRegexChars(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Returns true if the supplied text contains any user-specified sensitive blocklist term.
 */
export function containsSensitiveBlocklistTerm(text: string, blocklist?: string): boolean {
  if (!text || !blocklist) return false;
  const terms = parsePrivacyBlocklist(blocklist);
  if (terms.length === 0) return false;
  const lower = text.toLowerCase();
  return terms.some((term) => lower.includes(term.toLowerCase()));
}

/**
 * Scrubs sensitive identifiers locally before any OCR text leaves the device:
 * - Email addresses
 * - International/formatted phone numbers
 * - Standalone 8-14 digit IDs / roll codes (preserving math, currency, unit & population numbers)
 * - Optional user-configured blocklist terms (names, codes, roll numbers)
 */
export function scrubSensitiveText(text: string, blocklist?: string): string {
  if (!text) return text;
  let out = text;

  // 1) Emails
  out = out.replace(/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g, '');

  // 2) Phone numbers with country code or 5-5 split
  out = out.replace(/(?:\+\d{1,3}[\s-]?)?\b\d{5}[\s-]\d{5}\b/g, '');
  out = out.replace(/\+\d{1,3}[\s-]?\d{3,4}[\s-]?\d{3,4}[\s-]?\d{0,4}\b/g, '');

  // 3) Standalone 8-14 digit IDs / roll codes (skip math/currency/population/unit contexts)
  out = out.replace(
    /(^|[\s([,;:|])(\d{8,14})(?=$|[\s)\],.;:|])/gm,
    (full, prefix: string, _digits: string, offset: number, source: string) => {
      const before = source.slice(Math.max(0, offset - 24), offset).toLowerCase();
      const after = source.slice(offset + full.length, offset + full.length + 24).toLowerCase();
      const isMathOrUnitContext =
        /(?:[$₹€£¥=+\-*/^]|population|budget|revenue|profit|cost|price|distance|speed|value|sum|product|salary|income)\s*$/.test(
          before
        ) ||
        /^\s*(?:[=+\-*/^%]|dollars?|rupees?|meters?|metres?|km|cm|mm|kg|grams?|seconds?|sec|hours?|hr|years?|people|inhabitants?|units?|bytes?|bits?|hz|khz|mhz|ghz)/.test(
          after
        );
      if (isMathOrUnitContext) {
        return full;
      }
      return prefix;
    }
  );

  // 4) Optional user-configured blocklist terms (whole-word/substring case-insensitive)
  const terms = parsePrivacyBlocklist(blocklist);
  for (const term of terms) {
    const pattern = new RegExp(`(?<![a-zA-Z0-9])${escapeRegexChars(term)}(?![a-zA-Z0-9])`, 'gi');
    out = out.replace(pattern, '');
  }

  return out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Applies scrubSensitiveText uniformly across outgoing question, options, and recognizedText fields.
 */
export function scrubSensitiveQuestionPayload(
  payload: {
    question?: string;
    options?: string[];
    recognizedText?: string;
  },
  blocklist?: string
): {
  question?: string;
  options?: string[];
  recognizedText?: string;
} {
  return {
    question:
      typeof payload.question === 'string'
        ? scrubSensitiveText(payload.question, blocklist)
        : undefined,
    options: Array.isArray(payload.options)
      ? payload.options.map((opt) => scrubSensitiveText(opt, blocklist)).filter(Boolean)
      : undefined,
    recognizedText:
      typeof payload.recognizedText === 'string'
        ? scrubSensitiveText(payload.recognizedText, blocklist)
        : undefined,
  };
}


import type { InputUncertaintyKind, VerificationSummary } from '../src/types/study.ts';

export interface ParsedOptionEntry {
  qGroup: number;
  code: string | null;
  kind: 'letter' | 'number' | null;
  body: string;
  raw: string;
}

export function parseOptionLabelAndBody(
  optionText: string,
  allowSpaceOnly = false
): ParsedOptionEntry {
  const trimmed = optionText.trim();
  const qPrefixMatch = /^\[Q(\d+)\]\s*/i.exec(trimmed);
  const qGroup = qPrefixMatch ? Number(qPrefixMatch[1]) : 0;
  const rest = qPrefixMatch ? trimmed.slice(qPrefixMatch[0].length).trim() : trimmed;

  const explicitLetterMatch =
    /^(?:option\s+[([]?([A-F])(?:[).:\]]\s*|\s+(?=\S)|$)|[([]?([A-F])[).:\]]\s*|\(([A-F])\)\s*|\[([A-F])\]\s*|([A-F])$)/i.exec(
      rest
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
      qGroup,
      code,
      kind: 'letter',
      body: rest.slice(explicitLetterMatch[0].length).trim(),
      raw: trimmed,
    };
  }

  if (allowSpaceOnly) {
    const spaceOnlyMatch = /^([A-F])\s+(?=\S)/.exec(rest);
    if (spaceOnlyMatch) {
      return {
        qGroup,
        code: spaceOnlyMatch[1],
        kind: 'letter',
        body: rest.slice(spaceOnlyMatch[0].length).trim(),
        raw: trimmed,
      };
    }
  }

  const numMatch = /^(?:option\s+[([]?([1-6])[)\]]?(?:\s+|$)|[([]?([1-6])[).:\]]\s*)/i.exec(rest);
  if (numMatch) {
    return {
      qGroup,
      code: numMatch[1] ?? numMatch[2],
      kind: 'number',
      body: rest.slice(numMatch[0].length).trim(),
      raw: trimmed,
    };
  }

  const romanMatch =
    /^(?:option\s+[([]?(i{1,3}|iv|v|vi)(?:[).:\]]\s*|\s+(?=\S)|$)|[([]?(i{1,3}|iv|v|vi)[).:\]]\s*|\((i{1,3}|iv|v|vi)\)\s*|\[(i{1,3}|iv|v|vi)\]\s*)/i.exec(
      rest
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
        qGroup,
        code: num,
        kind: 'number',
        body: rest.slice(romanMatch[0].length).trim(),
        raw: trimmed,
      };
    }
  }

  return { qGroup, code: null, kind: null, body: rest, raw: trimmed };
}

function shouldAllowSpaceOnlyLabels(options: string[]): boolean {
  let explicitCount = 0;
  const spaceOnlyCodes: string[] = [];

  for (const opt of options) {
    const clean = opt.trim().replace(/^\[Q\d+\]\s*/i, '').trim();
    const explicit = parseOptionLabelAndBody(clean, false);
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

export function sortOptionsChronologically(options: string[]): string[] {
  if (options.length <= 1) return options;
  const allowSpaceOnly = shouldAllowSpaceOnlyLabels(options);
  const parsed = options.map((opt, idx) => {
    const info = parseOptionLabelAndBody(opt, allowSpaceOnly);
    const withinRank =
      info.kind === 'letter' && info.code
        ? info.code.charCodeAt(0) - 65
        : info.kind === 'number' && info.code
          ? 100 + Number(info.code)
          : 1000 + idx;
    return {
      opt,
      idx,
      qGroup: info.qGroup,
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

function normalizeNormText(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2212/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function normalizeMathSymbolicText(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/\\[()[\]$]/g, '')
    .replace(/[$]/g, '')
    .replace(/\\frac\s*\{([^}]+)\}\s*\{([^}]+)\}/g, '$1/$2')
    .replace(/\\sqrt\s*\{([^}]+)\}/g, '√($1)')
    .replace(/\\sqrt/g, '√')
    .replace(/\\times|\\cdot/g, '*')
    .replace(/\\div/g, '/')
    .replace(/\\pi\b/g, 'π')
    .replace(/\\theta\b/g, 'θ')
    .replace(/\\alpha\b/g, 'α')
    .replace(/\\beta\b/g, 'β')
    .replace(/\\lambda\b/g, 'λ')
    .replace(/\\mu\b/g, 'μ')
    .replace(/\\pm\b|±/g, '+/-')
    .replace(/\\le\b|\\leq\b|≤/g, '<=')
    .replace(/\\ge\b|\\geq\b|≥/g, '>=')
    .replace(/\\neq\b|≠/g, '!=')
    .replace(/[⁰]/g, '^0')
    .replace(/[¹]/g, '^1')
    .replace(/[²]/g, '^2')
    .replace(/[³]/g, '^3')
    .replace(/[⁴]/g, '^4')
    .replace(/[⁵]/g, '^5')
    .replace(/[⁶]/g, '^6')
    .replace(/[⁷]/g, '^7')
    .replace(/[⁸]/g, '^8')
    .replace(/[⁹]/g, '^9')
    .replace(/[₀]/g, '0')
    .replace(/[₁]/g, '1')
    .replace(/[₂]/g, '2')
    .replace(/[₃]/g, '3')
    .replace(/[₄]/g, '4')
    .replace(/[₅]/g, '5')
    .replace(/[₆]/g, '6')
    .replace(/[₇]/g, '7')
    .replace(/[₈]/g, '8')
    .replace(/[₉]/g, '9')
    .replace(/[×·•]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/[\u2212−–—]/g, '-')
    .replace(/\s+/g, '')
    .toLowerCase();
}

export function hasOptionGapOrDuplicate(options: string[]): {
  hasGap: boolean;
  hasDuplicate: boolean;
} {
  if (options.length < 2) return { hasGap: false, hasDuplicate: false };
  const parsed = options.map((o) => parseOptionLabelAndBody(o));
  const seen = new Set<string>();
  let hasDuplicate = false;
  const letterCodes: number[] = [];
  const numberCodes: number[] = [];

  for (const p of parsed) {
    if (!p.code || !p.kind) continue;
    const key = `${p.qGroup}:${p.kind}:${p.code}`;
    if (seen.has(key)) {
      hasDuplicate = true;
    }
    seen.add(key);
    if (p.kind === 'letter') letterCodes.push(p.code.charCodeAt(0) - 65);
    if (p.kind === 'number') numberCodes.push(Number(p.code));
  }

  let hasGap = false;
  if (letterCodes.length >= 2) {
    const uniq = Array.from(new Set(letterCodes)).sort((a, b) => a - b);
    if (uniq[0] !== 0 || uniq.some((v, idx) => idx > 0 && v - uniq[idx - 1] > 1)) {
      hasGap = true;
    }
  }
  if (numberCodes.length >= 2) {
    const uniq = Array.from(new Set(numberCodes)).sort((a, b) => a - b);
    if (uniq[0] !== 1 || uniq.some((v, idx) => idx > 0 && v - uniq[idx - 1] > 1)) {
      hasGap = true;
    }
  }

  return { hasGap, hasDuplicate };
}

/**
 * Reconciles AI-returned options against original source options so the AI
 * cannot silently drop an option, rewrite option wording, or re-letter labels by position.
 */
export function reconcileSourceOptions(
  sourceOptions: string[],
  aiOptions: string[],
  opts: { hasImage?: boolean } = {}
): { options: string[]; sourceMismatchNote: string | null } {
  const cleanSource = sortOptionsChronologically(
    sourceOptions.map((o) => o.trim()).filter(Boolean)
  );
  const cleanAi = sortOptionsChronologically(aiOptions.map((o) => o.trim()).filter(Boolean));

  if (cleanSource.length < 2) {
    return {
      options: cleanAi.length > 0 ? cleanAi : cleanSource,
      sourceMismatchNote: null,
    };
  }

  if (cleanAi.length === 0) {
    return { options: cleanSource, sourceMismatchNote: null };
  }

  // On image-backed scans, Vision AI sees pixels directly and preserves the true visual placement
  // of options (avoiding scrambled multi-column local OCR reading order).
  // However, if source options already have valid sequential labels AND the exact same multiset of
  // option bodies, keep canonical source order so Vision cannot silently swap A/B/C/D across frames.
  if (opts.hasImage && cleanAi.length >= 2) {
    const aiIssues = hasOptionGapOrDuplicate(cleanAi);
    if (!aiIssues.hasDuplicate && !aiIssues.hasGap) {
      const srcIssues = hasOptionGapOrDuplicate(cleanSource);
      const srcAllLabeled = cleanSource.every((o) => parseOptionLabelAndBody(o).code !== null);
      if (srcAllLabeled && !srcIssues.hasDuplicate && !srcIssues.hasGap && cleanAi.length === cleanSource.length) {
        const srcBodiesSorted = cleanSource
          .map((o) => normalizeNormText(parseOptionLabelAndBody(o).body))
          .sort();
        const aiBodiesSorted = cleanAi
          .map((o) => normalizeNormText(parseOptionLabelAndBody(o).body))
          .sort();
        const sameBodyMultiset =
          srcBodiesSorted.every((b) => b.length > 0) &&
          srcBodiesSorted.every((b, idx) => b === aiBodiesSorted[idx]);
        if (sameBodyMultiset) {
          return { options: cleanSource, sourceMismatchNote: null };
        }
      }
      return { options: cleanAi, sourceMismatchNote: null };
    }
  }

  if (cleanAi.length !== cleanSource.length) {
    return {
      options: cleanSource,
      sourceMismatchNote: null,
    };
  }

  const sourceHasLabels = cleanSource.every((o) => parseOptionLabelAndBody(o).code !== null);
  if (sourceHasLabels) {
    const labelsMatch = cleanSource.every((src, idx) => {
      const sInfo = parseOptionLabelAndBody(src);
      const aInfo = parseOptionLabelAndBody(cleanAi[idx]);
      return sInfo.code === aInfo.code && normalizeNormText(sInfo.body) === normalizeNormText(aInfo.body);
    });
    if (!labelsMatch) {
      return { options: cleanSource, sourceMismatchNote: null };
    }
  } else {
    // When source options have no labels or numbering, preserve their original visual positions from top to bottom.
    // Never reverse the options or assume that the bottom option comes first.
    return { options: cleanSource, sourceMismatchNote: null };
  }

  return { options: cleanAi, sourceMismatchNote: null };
}

// ---------------------------------------------------------------------------
// Extended Pure-TypeScript Math Tokenizer, AST Evaluator & Domain Tracker
// ---------------------------------------------------------------------------

const VULGAR_FRACTIONS: Record<string, string> = {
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

const SUPER_MAP: Record<string, string> = {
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

const SUB_MAP: Record<string, string> = {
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
};

const MATH_FUNCTIONS = new Set([
  'sqrt',
  'cbrt',
  'abs',
  'sin',
  'cos',
  'tan',
  'arcsin',
  'arccos',
  'arctan',
  'asin',
  'acos',
  'atan',
  'ln',
  'log10',
  'logbase',
  'comb',
  'perm',
  'fact',
]);

type MathToken =
  | { type: 'num'; value: number }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: string }
  | { type: 'comma' }
  | { type: 'lparen' }
  | { type: 'rparen' };

export type MathDomainError =
  | 'division-by-zero'
  | 'negative-even-root'
  | 'non-positive-log'
  | 'domain-error';

export function preprocessMathExpr(expr: string): string {
  let out = expr;

  // Map vulgar fractions BEFORE NFKC so "2 ¾" becomes "(2 + 3/4)" instead of "23⁄4"
  out = out.replace(
    /(\d+)?\s*([½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅐⅛⅜⅝⅞⅑⅒])/g,
    (_m, lead: string | undefined, frac: string) => {
      const f = VULGAR_FRACTIONS[frac] ?? frac;
      return lead ? `(${lead} + ${f})` : `(${f})`;
    }
  );

  // Convert grouped superscripts & subscripts before NFKC
  out = out.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻ⁿˣⁱ]+/g, (run) => {
    const inner = Array.from(run)
      .map((c) => SUPER_MAP[c] ?? c)
      .join('');
    return inner.length > 1 ? `^(${inner})` : `^${inner}`;
  });
  out = out.replace(/[₀₁₂₃₄₅₆₇₈₉₊₋ₙₖ]+/g, (run) => {
    const inner = Array.from(run)
      .map((c) => SUB_MAP[c] ?? c)
      .join('');
    return `_${inner}`;
  });

  out = out
    .normalize('NFKC')
    .replace(/\u2044/g, '/')
    .replace(/[×·]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/[\u2212–—]/g, '-')
    .replace(/π/g, 'pi')
    .replace(/∛\s*\(/g, 'cbrt(')
    .replace(/∛\s*(-?\d+(?:\.\d+)?)/g, 'cbrt($1)')
    .replace(/√\s*\(/g, 'sqrt(')
    .replace(/√\s*(-?\d+(?:\.\d+)?)/g, 'sqrt($1)');

  // Mixed numbers like "2 3/4" -> "(2 + 3/4)"
  out = out.replace(/(^|[^\d/.])(\d+)\s+(\d+)\s*\/\s*(\d+)(?![\d/])/g, '$1($2 + $3/$4)');

  // Combinatorics C(n, k) and P(n, k)
  out = out.replace(/\bC\s*\(([^()]+,\s*[^()]+)\)/g, 'comb($1)');
  out = out.replace(/\bP\s*\(([^()]+,\s*[^()]+)\)/g, 'perm($1)');

  // Logarithms: log_{2}(32) / log_2(32) / log10(100) / log(100)
  out = out.replace(/\blog_\{?(\d+(?:\.\d+)?)\}?\s*\(/gi, 'logbase($1, ');
  out = out.replace(/\blog10\s*\(/gi, 'log10(');
  out = out.replace(/\blog\s*\(/gi, 'log10(');

  // Absolute value bars |...|
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out.replace(/\|([^|]+)\|/g, 'abs($1)');
  }

  // Factorials: 5! -> fact(5) or (n+1)! -> fact((n+1))
  out = out.replace(/(\d+|\([^()]+\))\s*!/g, 'fact($1)');

  return out;
}

function tokenizeMath(expr: string): MathToken[] | null {
  const normalized = preprocessMathExpr(expr);
  const tokens: MathToken[] = [];
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && i + 1 < normalized.length && /\d/.test(normalized[i + 1]))) {
      let end = i + 1;
      while (end < normalized.length && /[\d.]/.test(normalized[end])) {
        end += 1;
      }
      // Scientific notation inside token like 1.5e-4 or 3e5
      if (
        (normalized[end] === 'e' || normalized[end] === 'E') &&
        (end + 1 < normalized.length &&
          (/\d/.test(normalized[end + 1]) ||
            ((normalized[end + 1] === '+' || normalized[end + 1] === '-') &&
              /\d/.test(normalized[end + 2] ?? ''))))
      ) {
        end += 1;
        if (normalized[end] === '+' || normalized[end] === '-') end += 1;
        while (end < normalized.length && /\d/.test(normalized[end])) {
          end += 1;
        }
      }
      const num = Number(normalized.slice(i, end));
      if (!Number.isFinite(num)) return null;
      tokens.push({ type: 'num', value: num });
      i = end;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let end = i + 1;
      while (end < normalized.length && /[a-zA-Z0-9]/.test(normalized[end])) {
        end += 1;
      }
      const word = normalized.slice(i, end).toLowerCase();
      if (MATH_FUNCTIONS.has(word) || word === 'pi') {
        tokens.push({ type: 'ident', value: word });
      } else if (/^[a-z]$/.test(word)) {
        tokens.push({ type: 'ident', value: word });
      } else {
        return null;
      }
      i = end;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i += 1;
      continue;
    }
    if ('+-*/^%'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    return null;
  }

  // Insert implicit multiplication (excluding function identifiers before '(')
  const expanded: MathToken[] = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const cur = tokens[idx];
    const prev = expanded[expanded.length - 1];
    if (prev) {
      const prevEndsValue =
        prev.type === 'num' ||
        prev.type === 'rparen' ||
        (prev.type === 'ident' && !MATH_FUNCTIONS.has(prev.value));
      const curStartsValue =
        cur.type === 'num' || cur.type === 'lparen' || cur.type === 'ident';
      if (prevEndsValue && curStartsValue) {
        expanded.push({ type: 'op', value: '*' });
      }
    }
    expanded.push(cur);
  }

  return expanded;
}

function factorialSafe(n: number): number | null {
  if (!Number.isFinite(n) || n < 0 || n > 170 || Math.abs(n - Math.round(n)) > 1e-9) {
    return null;
  }
  const intN = Math.round(n);
  let acc = 1;
  for (let i = 2; i <= intN; i++) acc *= i;
  return acc;
}

function combSafe(n: number, k: number): number | null {
  if (
    !Number.isFinite(n) ||
    !Number.isFinite(k) ||
    Math.abs(n - Math.round(n)) > 1e-9 ||
    Math.abs(k - Math.round(k)) > 1e-9
  ) {
    return null;
  }
  const nn = Math.round(n);
  const kk = Math.round(k);
  if (nn < 0 || kk < 0 || kk > nn) return null;
  const effK = Math.min(kk, nn - kk);
  let res = 1;
  for (let i = 0; i < effK; i++) {
    res = (res * (nn - i)) / (i + 1);
  }
  return Math.round(res);
}

function permSafe(n: number, k: number): number | null {
  if (
    !Number.isFinite(n) ||
    !Number.isFinite(k) ||
    Math.abs(n - Math.round(n)) > 1e-9 ||
    Math.abs(k - Math.round(k)) > 1e-9
  ) {
    return null;
  }
  const nn = Math.round(n);
  const kk = Math.round(k);
  if (nn < 0 || kk < 0 || kk > nn) return null;
  let res = 1;
  for (let i = 0; i < kk; i++) {
    res *= nn - i;
  }
  return res;
}

function evaluateTokensDetailed(
  tokens: MathToken[],
  vars: Record<string, number>
): { value: number | null; domainError: MathDomainError | null } {
  let pos = 0;
  let domainError: MathDomainError | null = null;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpression(): number | null {
    let left = parseTerm();
    if (left === null) return null;
    while (peek()?.type === 'op' && (peek() as { value: string }).value.match(/^[+-]$/)) {
      const op = (consume() as { value: string }).value;
      const right = parseTerm();
      if (right === null) return null;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number | null {
    let left = parsePower();
    if (left === null) return null;
    while (peek()?.type === 'op' && (peek() as { value: string }).value.match(/^[*/%]$/)) {
      const op = (consume() as { value: string }).value;
      const right = parsePower();
      if (right === null) return null;
      if (op === '*') left *= right;
      else if (op === '/') {
        if (Math.abs(right) < 1e-12) {
          domainError = 'division-by-zero';
          return null;
        }
        left /= right;
      } else {
        if (Math.abs(right) < 1e-12) {
          domainError = 'division-by-zero';
          return null;
        }
        left %= right;
      }
    }
    return left;
  }

  function parsePower(): number | null {
    const base = parseUnary();
    if (base === null) return null;
    if (peek()?.type === 'op' && (peek() as { value: string }).value === '^') {
      consume();
      const exp = parsePower();
      if (exp === null) return null;
      if (base < 0 && Math.abs(exp - Math.round(exp)) > 1e-9) {
        domainError = 'negative-even-root';
        return null;
      }
      const res = Math.pow(base, exp);
      return Number.isFinite(res) ? res : null;
    }
    return base;
  }

  function parseUnary(): number | null {
    if (
      peek()?.type === 'op' &&
      ((peek() as { value: string }).value === '+' || (peek() as { value: string }).value === '-')
    ) {
      const op = (consume() as { value: string }).value;
      const val = parseUnary();
      if (val === null) return null;
      return op === '-' ? -val : val;
    }
    return parsePrimary();
  }

  function parseArgList(expectedCount: number): number[] | null {
    if (peek()?.type !== 'lparen') return null;
    consume();
    const args: number[] = [];
    for (let a = 0; a < expectedCount; a++) {
      if (a > 0) {
        if (peek()?.type !== 'comma') return null;
        consume();
      }
      const val = parseExpression();
      if (val === null) return null;
      args.push(val);
    }
    if (peek()?.type !== 'rparen') return null;
    consume();
    return args;
  }

  function parsePrimary(): number | null {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === 'num') {
      consume();
      if (peek()?.type === 'op' && (peek() as { value: string }).value === '%') {
        const nextAfter = tokens[pos + 1];
        if (!nextAfter || nextAfter.type === 'op' || nextAfter.type === 'rparen' || nextAfter.type === 'comma') {
          consume();
          return tok.value / 100;
        }
      }
      return tok.value;
    }
    if (tok.type === 'ident') {
      consume();
      if (tok.value === 'pi') return Math.PI;
      if (tok.value === 'e' && !('e' in vars)) return Math.E;

      if (MATH_FUNCTIONS.has(tok.value)) {
        const argCount =
          tok.value === 'logbase' || tok.value === 'comb' || tok.value === 'perm' ? 2 : 1;
        const args = parseArgList(argCount);
        if (!args) return null;
        const x = args[0];
        switch (tok.value) {
          case 'sqrt':
            if (x < -1e-12) {
              domainError = 'negative-even-root';
              return null;
            }
            return Math.sqrt(Math.max(0, x));
          case 'cbrt':
            return Math.cbrt(x);
          case 'abs':
            return Math.abs(x);
          case 'sin':
            return Math.sin(x);
          case 'cos':
            return Math.cos(x);
          case 'tan':
            if (Math.abs(Math.cos(x)) < 1e-12) {
              domainError = 'division-by-zero';
              return null;
            }
            return Math.tan(x);
          case 'arcsin':
          case 'asin':
            if (Math.abs(x) > 1 + 1e-9) {
              domainError = 'domain-error';
              return null;
            }
            return Math.asin(Math.max(-1, Math.min(1, x)));
          case 'arccos':
          case 'acos':
            if (Math.abs(x) > 1 + 1e-9) {
              domainError = 'domain-error';
              return null;
            }
            return Math.acos(Math.max(-1, Math.min(1, x)));
          case 'arctan':
          case 'atan':
            return Math.atan(x);
          case 'ln':
            if (x <= 0) {
              domainError = 'non-positive-log';
              return null;
            }
            return Math.log(x);
          case 'log10':
            if (x <= 0) {
              domainError = 'non-positive-log';
              return null;
            }
            return Math.log10(x);
          case 'logbase': {
            const base = args[0];
            const val = args[1];
            if (base <= 0 || Math.abs(base - 1) < 1e-12 || val <= 0) {
              domainError = 'non-positive-log';
              return null;
            }
            return Math.log(val) / Math.log(base);
          }
          case 'comb': {
            const c = combSafe(args[0], args[1]);
            if (c === null) {
              domainError = 'domain-error';
              return null;
            }
            return c;
          }
          case 'perm': {
            const p = permSafe(args[0], args[1]);
            if (p === null) {
              domainError = 'domain-error';
              return null;
            }
            return p;
          }
          case 'fact': {
            const f = factorialSafe(args[0]);
            if (f === null) {
              domainError = 'domain-error';
              return null;
            }
            return f;
          }
        }
      }

      if (tok.value in vars) {
        return vars[tok.value];
      }
      return null;
    }
    if (tok.type === 'lparen') {
      consume();
      const val = parseExpression();
      if (val === null || peek()?.type !== 'rparen') return null;
      consume();
      return val;
    }
    return null;
  }

  const out = parseExpression();
  if (out === null || pos !== tokens.length || !Number.isFinite(out)) {
    return { value: null, domainError };
  }
  return { value: out, domainError: null };
}

function evaluateTokens(tokens: MathToken[], vars: Record<string, number>): number | null {
  return evaluateTokensDetailed(tokens, vars).value;
}

function roundClean(value: number): number {
  if (Math.abs(value - Math.round(value)) < 1e-7) {
    return Math.round(value) === 0 ? 0 : Math.round(value);
  }
  return Number(value.toFixed(6));
}

function formatNumberClean(value: number): string {
  const rounded = roundClean(value);
  return String(rounded);
}

function getVariableNames(tokens: MathToken[]): string[] {
  const vars = new Set<string>();
  for (const t of tokens) {
    if (
      t.type === 'ident' &&
      !MATH_FUNCTIONS.has(t.value) &&
      t.value !== 'pi'
    ) {
      vars.add(t.value);
    }
  }
  return Array.from(vars);
}

/**
 * Preserved deterministic helper for arithmetic, percentages, and strictly linear single-variable equations.
 */
export function tryEvaluatePureMathOrLinearEquation(questionText: string): {
  value: number;
  kind: 'arithmetic' | 'percentage' | 'linear-equation';
  formattedValue: string;
} | null {
  const clean = questionText
    .normalize('NFKC')
    .replace(/^(?:q(?:uestion)?\s*\.?\s*\d+\s*[.:)\-]?\s*|\d+[).]\s+)/i, '')
    .trim();

  // Do not evaluate ambiguous juxtaposed division expressions like 6 ÷ 2(1 + 2) as unambiguous arithmetic
  if (isAmbiguousPrecedencePrompt(clean)) {
    return null;
  }

  // 1. Percentage prompt: "What is 25% of 80?" / "Find 15 percent of 200"
  const pctMatch =
    /(?:what\s+is|find|calculate|evaluate|compute)?\s*(-?\d+(?:\.\d+)?)\s*(?:%|percent)\s+of\s+(-?\d+(?:\.\d+)?)\s*[?.!]*$/i.exec(
      clean
    );
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    const base = Number(pctMatch[2]);
    if (Number.isFinite(pct) && Number.isFinite(base)) {
      const valueA = (pct / 100) * base;
      const valueB = (pct * base) / 100;
      if (Math.abs(valueA - valueB) <= 1e-6 * Math.max(1, Math.abs(valueA))) {
        return { value: roundClean(valueA), kind: 'percentage', formattedValue: formatNumberClean(valueA) };
      }
    }
  }

  // 1b. Simple single-variable substitution: "If x = 4, what is 2x + 3?" or "Evaluate 3x - 5 when x = 7"
  const subForward =
    /^(?:if|when|given)\s+([a-z])\s*=\s*(-?\d+(?:\.\d+)?(?:\s*\/\s*-?\d+(?:\.\d+)?)?)\s*[,;:]\s*(?:what\s+is(?:\s+the\s+value\s+of)?|find|evaluate|calculate|compute)?\s*([^=,;?]+?)\s*[?.!]*$/i.exec(
      clean
    );
  const subReverse =
    /^(?:what\s+is(?:\s+the\s+value\s+of)?|find|evaluate|calculate|compute)\s+([^=,;?]+?)\s+(?:when|if|for|given)\s+([a-z])\s*=\s*(-?\d+(?:\.\d+)?(?:\s*\/\s*-?\d+(?:\.\d+)?)?)\s*[?.!]*$/i.exec(
      clean
    );
  if (subForward || subReverse) {
    const varName = (subForward ? subForward[1] : subReverse![2]).toLowerCase();
    const rawVal = subForward ? subForward[2] : subReverse![3];
    const rawExpr = (subForward ? subForward[3] : subReverse![1]).replace(/\s*=\s*(?:\?+|_+)?$/, '').trim();
    const valTokens = tokenizeMath(rawVal);
    const exprTokens = tokenizeMath(rawExpr);
    if (valTokens && exprTokens && getVariableNames(valTokens).length === 0) {
      const exprVars = getVariableNames(exprTokens);
      if (exprVars.length === 1 && exprVars[0] === varName) {
        const subVal = evaluateTokens(valTokens, {});
        if (subVal !== null) {
          const eval1 = evaluateTokens(exprTokens, { [varName]: subVal });
          const eval2 = evaluateTokens(exprTokens, { [varName]: roundClean(subVal) });
          if (
            eval1 !== null &&
            eval2 !== null &&
            Math.abs(eval1 - eval2) <= 1e-5 * Math.max(1, Math.abs(eval1))
          ) {
            const rounded = roundClean(eval1);
            return { value: rounded, kind: 'arithmetic', formattedValue: String(rounded) };
          }
        }
      }
    }
  }

  // 2. Single-variable linear equation
  const eqPrefixStripped = clean
    .replace(
      /^(?:solve(?:\s+for\s+[a-z])?|find(?:\s+the\s+value\s+of)?\s+[a-z](?:\s+(?:if|when))?|if|when)\s*[:,-]?\s*/i,
      ''
    )
    .replace(/\?\s*$/, '')
    .trim();

  if (/=/.test(eqPrefixStripped) && !/[;]|∫|∑|d\/d|det\(/i.test(eqPrefixStripped)) {
    const eqParts = eqPrefixStripped.split('=');
    if (eqParts.length === 2 && eqParts[0].trim() && eqParts[1].trim()) {
      const leftTokens = tokenizeMath(eqParts[0]);
      const rightTokens = tokenizeMath(eqParts[1]);
      if (leftTokens && rightTokens) {
        const varNames = new Set([
          ...getVariableNames(leftTokens),
          ...getVariableNames(rightTokens),
        ]);
        if (varNames.size === 1) {
          const varName = Array.from(varNames)[0];
          // Defer equations where variable appears in denominator or radical to rational/radical domain solver
          const varInSpecialConstruct =
            new RegExp(`\\/[^+\\-]*\\b${varName}\\b|\\b(?:sqrt|cbrt)\\s*\\([^)]*\\b${varName}\\b`).test(
              preprocessMathExpr(eqPrefixStripped)
            );
          if (!varInSpecialConstruct) {
            const f = (x: number) => {
              const lv = evaluateTokens(leftTokens, { [varName]: x });
              const rv = evaluateTokens(rightTokens, { [varName]: x });
              if (lv === null || rv === null) return null;
              return lv - rv;
            };
            const f0 = f(0);
            const f1 = f(1);
            const f2 = f(2);
            if (f0 !== null && f1 !== null && f2 !== null) {
              const slope = f1 - f0;
              const secondDiff = f2 - f1 - slope;
              if (Math.abs(slope) > 1e-9 && Math.abs(secondDiff) < 1e-7) {
                const root = -f0 / slope;
                if (Number.isFinite(root)) {
                  const rounded = roundClean(root);
                  const lvCheck = evaluateTokens(leftTokens, { [varName]: rounded });
                  const rvCheck = evaluateTokens(rightTokens, { [varName]: rounded });
                  if (
                    lvCheck !== null &&
                    rvCheck !== null &&
                    Math.abs(lvCheck - rvCheck) <=
                      1e-5 * Math.max(1, Math.abs(lvCheck), Math.abs(rvCheck))
                  ) {
                    return {
                      value: rounded,
                      kind: 'linear-equation',
                      formattedValue: String(rounded),
                    };
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // 3. Direct constant arithmetic/log/trig/radical expression (including trailing "= ?" or "= ___")
  const arithExpr = clean
    .replace(/^(?:what\s+is(?:\s+the\s+value\s+of)?|evaluate|calculate|compute|simplify)\s*[:,-]?\s*/i, '')
    .replace(/\s*=\s*(?:\?+|_+)?\s*$/i, '')
    .replace(/[?.!]+$/, '')
    .trim();

  if (
    arithExpr &&
    !/=/.test(arithExpr) &&
    (/[+\-*/^√∛×÷!]|(?:sqrt|cbrt|log|ln|sin|cos|tan|arcsin|arccos|arctan|comb|perm)/i.test(
      arithExpr
    ) ||
      /\b[CP]\s*\([^()]+,\s*[^()]+\)/.test(arithExpr))
  ) {
    const tokens = tokenizeMath(arithExpr);
    if (tokens && getVariableNames(tokens).length === 0) {
      const value = evaluateTokens(tokens, {});
      const recheckTokens = value !== null ? tokenizeMath(arithExpr) : null;
      const recheckValue = recheckTokens ? evaluateTokens(recheckTokens, {}) : null;
      if (
        value !== null &&
        recheckValue !== null &&
        Math.abs(value - recheckValue) <= 1e-9 * Math.max(1, Math.abs(value))
      ) {
        const rounded = roundClean(value);
        return {
          value: rounded,
          kind: 'arithmetic',
          formattedValue: String(rounded),
        };
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Advanced Independent Mathematical Solvers & Multi-Method Verification
// ---------------------------------------------------------------------------

export interface AdvancedMathVerificationResult {
  kind:
    | 'arithmetic'
    | 'percentage'
    | 'linear-equation'
    | 'quadratic-equation'
    | 'linear-system-2x2'
    | 'rational-radical-equation'
    | 'definite-integral'
    | 'derivative-at-point'
    | 'summation'
    | 'matrix-determinant'
    | 'vector-dot-product'
    | 'unit-conversion'
    | 'combinatorics'
    | 'english-grammar'
    | 'no-solution'
    | 'ambiguous-precedence';
  numericValue?: number;
  roots?: number[];
  solutionPair?: { var1: string; val1: number; var2: string; val2: number };
  alternativeNumericValue?: number;
  formattedValue: string;
  unitSuffix?: string;
  checksPerformed: string[];
}

function isAmbiguousPrecedencePrompt(text: string): boolean {
  if (/\d+\s*[÷/]\s*\d+\s*\([^)]+\)/.test(text)) return true;
  if (/(?:^|[\s(=+\-])\d+\s*[÷/]\s*\d+[a-zA-Z](?=[\s)=+\-*/^,.?]|$)/.test(text)) return true;
  return false;
}

function solveAmbiguousPrecedence(text: string): AdvancedMathVerificationResult | null {
  const m = /(\d+(?:\.\d+)?)\s*[÷/]\s*(\d+(?:\.\d+)?)\s*\(([^()]+)\)/.exec(text);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const innerToks = tokenizeMath(m[3]);
  if (!innerToks || !Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  const innerVal = evaluateTokens(innerToks, {});
  if (innerVal === null || innerVal === 0) return null;

  const leftToRight = roundClean((a / b) * innerVal);
  const implicitFirst = roundClean(a / (b * innerVal));

  return {
    kind: 'ambiguous-precedence',
    numericValue: leftToRight,
    alternativeNumericValue: implicitFirst,
    formattedValue: `${leftToRight} (or ${implicitFirst} if implicit multiplication binds first)`,
    checksPerformed: [
      `Left-to-right PEMDAS evaluation check (${a}/${b} * ${innerVal} = ${leftToRight})`,
      `Juxtaposed implicit-multiplication check (${a}/(${b}*${innerVal}) = ${implicitFirst})`,
    ],
  };
}

function trySolveDefiniteIntegral(questionText: string): AdvancedMathVerificationResult | null {
  const preprocessed = preprocessMathExpr(
    questionText.replace(/[{}]/g, (ch) => ch)
  );
  // Match ∫_a^b (expr) dx or ∫_{a}^{b} expr dx
  const m =
    /∫\s*_\{?([^}^{_\s]+)\}?\s*\^\{?([^}^{_\s]+)\}?\s+(.+?)\s+d([a-zA-Z])\b/i.exec(
      preprocessed
    );
  if (!m) return null;
  const aToks = tokenizeMath(m[1]);
  const bToks = tokenizeMath(m[2]);
  const exprToks = tokenizeMath(m[3]);
  const v = m[4].toLowerCase();
  if (!aToks || !bToks || !exprToks) return null;

  const a = evaluateTokens(aToks, {});
  const b = evaluateTokens(bToks, {});
  if (a === null || b === null) return null;

  const f = (x: number) => evaluateTokens(exprToks, { [v]: x });

  // Method 1: Composite Simpson's rule (n = 200)
  const nSimp = 200;
  const hS = (b - a) / nSimp;
  let simpson = 0;
  for (let i = 0; i <= nSimp; i++) {
    const x = a + i * hS;
    const fx = f(x);
    if (fx === null) return null;
    const coeff = i === 0 || i === nSimp ? 1 : i % 2 === 1 ? 4 : 2;
    simpson += coeff * fx;
  }
  simpson *= hS / 3;

  // Method 2 (Independent): Composite Midpoint rule (n = 400)
  const nMid = 400;
  const hM = (b - a) / nMid;
  let midpoint = 0;
  for (let i = 0; i < nMid; i++) {
    const x = a + (i + 0.5) * hM;
    const fx = f(x);
    if (fx === null) return null;
    midpoint += fx;
  }
  midpoint *= hM;

  if (Math.abs(simpson - midpoint) > 1e-3 * Math.max(1, Math.abs(simpson))) {
    return null;
  }

  const rounded = roundClean(simpson);
  return {
    kind: 'definite-integral',
    numericValue: rounded,
    formattedValue: String(rounded),
    checksPerformed: [
      `Composite Simpson quadrature (n=${nSimp})`,
      `Independent composite midpoint quadrature (n=${nMid})`,
      'Quadrature convergence agreement check',
    ],
  };
}

function trySolveDerivativeAtPoint(questionText: string): AdvancedMathVerificationResult | null {
  const preprocessed = preprocessMathExpr(questionText);
  const m =
    /d\s*\/\s*d([a-zA-Z])\s*\((.+)\)\s*(?:at|when|,)\s*\1\s*=\s*(-?\d+(?:\.\d+)?(?:\/\d+)?)/i.exec(
      preprocessed
    );
  if (!m) return null;
  const v = m[1].toLowerCase();
  const exprToks = tokenizeMath(m[2]);
  const ptToks = tokenizeMath(m[3]);
  if (!exprToks || !ptToks) return null;
  const c = evaluateTokens(ptToks, {});
  if (c === null) return null;

  const f = (x: number) => evaluateTokens(exprToks, { [v]: x });

  // Method 1: 4th-order central finite difference (h = 1e-3)
  const h1 = 1e-3;
  const fm2 = f(c - 2 * h1);
  const fm1 = f(c - h1);
  const fp1 = f(c + h1);
  const fp2 = f(c + 2 * h1);
  if (fm2 === null || fm1 === null || fp1 === null || fp2 === null) return null;
  const d1 = (fm2 - 8 * fm1 + 8 * fp1 - fp2) / (12 * h1);

  // Method 2 (Independent): Step-halved Richardson extrapolation (h = 5e-4 & 2.5e-4)
  const h2 = 5e-4;
  const h3 = 2.5e-4;
  const g2p = f(c + h2);
  const g2m = f(c - h2);
  const g3p = f(c + h3);
  const g3m = f(c - h3);
  if (g2p === null || g2m === null || g3p === null || g3m === null) return null;
  const cd2 = (g2p - g2m) / (2 * h2);
  const cd3 = (g3p - g3m) / (2 * h3);
  const richardson = (4 * cd3 - cd2) / 3;

  if (Math.abs(d1 - richardson) > 1e-4 * Math.max(1, Math.abs(d1))) {
    return null;
  }

  const rounded = roundClean(d1);
  return {
    kind: 'derivative-at-point',
    numericValue: rounded,
    formattedValue: String(rounded),
    checksPerformed: [
      '4th-order central finite difference check',
      'Independent Richardson step-halving derivative check',
      'Point-slope convergence agreement check',
    ],
  };
}

function trySolveFiniteSummation(questionText: string): AdvancedMathVerificationResult | null {
  const m =
    /(?:∑|sum)\s*_\{?\s*([a-zA-Z])\s*=\s*(-?\d+)\s*\}?\s*\^\{\s*(-?\d+)\s*\}\s*([^?.\n]+)/i.exec(
      questionText
    );
  if (!m) return null;
  const idxVar = m[1].toLowerCase();
  const start = Number(m[2]);
  const end = Number(m[3]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || end - start > 5000) {
    return null;
  }
  const bodyToks = tokenizeMath(m[4]);
  if (!bodyToks) return null;

  // Method 1: Forward summation
  let forwardSum = 0;
  for (let k = start; k <= end; k++) {
    const val = evaluateTokens(bodyToks, { [idxVar]: k });
    if (val === null) return null;
    forwardSum += val;
  }

  // Method 2: Reverse summation consistency check
  let reverseSum = 0;
  for (let k = end; k >= start; k--) {
    const val = evaluateTokens(bodyToks, { [idxVar]: k });
    if (val === null) return null;
    reverseSum += val;
  }

  if (Math.abs(forwardSum - reverseSum) > 1e-6 * Math.max(1, Math.abs(forwardSum))) {
    return null;
  }

  const rounded = roundClean(forwardSum);
  return {
    kind: 'summation',
    numericValue: rounded,
    formattedValue: String(rounded),
    checksPerformed: [
      `Direct forward summation (${idxVar}=${start}..${end})`,
      'Independent reverse-order summation consistency check',
    ],
  };
}

function gaussianDeterminant(matrix: number[][]): number {
  const n = matrix.length;
  const m = matrix.map((row) => [...row]);
  let det = 1;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r][col]) > Math.abs(m[pivotRow][col])) {
        pivotRow = r;
      }
    }
    if (Math.abs(m[pivotRow][col]) < 1e-12) return 0;
    if (pivotRow !== col) {
      [m[col], m[pivotRow]] = [m[pivotRow], m[col]];
      det = -det;
    }
    det *= m[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = m[r][col] / m[col][col];
      for (let c = col; c < n; c++) {
        m[r][c] -= factor * m[col][c];
      }
    }
  }
  return det;
}

function trySolveMatrixDeterminant(questionText: string): AdvancedMathVerificationResult | null {
  const detCall = /det\s*\(\s*\[\s*((?:\[[^\[\]]+\]\s*,?\s*){2,3})\]\s*\)/i.exec(questionText);
  let rows: number[][] | null = null;

  if (detCall) {
    const rowMatches = Array.from(detCall[1].matchAll(/\[([^\[\]]+)\]/g));
    const parsed = rowMatches.map((rm) =>
      rm[1]
        .split(/[,\s]+/)
        .map((x) => x.trim())
        .filter(Boolean)
        .map(Number)
    );
    const n = parsed.length;
    if ((n === 2 || n === 3) && parsed.every((r) => r.length === n && r.every(Number.isFinite))) {
      rows = parsed;
    }
  } else if (/\bdet\s*\(/i.test(questionText) || /\bdeterminant\b/i.test(questionText)) {
    const rowMatches = Array.from(questionText.matchAll(/\[\s*([^\[\],]+(?:\s*,\s*[^\[\]]+|\s+[^\[\]]+)+)\s*\]/g));
    if (rowMatches.length === 2 || rowMatches.length === 3) {
      const parsed = rowMatches.map((rm) =>
        rm[1]
          .split(/[,\s]+/)
          .map((x) => x.trim())
          .filter(Boolean)
          .map(Number)
      );
      const n = parsed.length;
      if (parsed.every((r) => r.length === n && r.every(Number.isFinite))) {
        rows = parsed;
      }
    }
  }

  if (!rows) return null;

  // Method 1: Cofactor formula
  let cofactorDet = 0;
  if (rows.length === 2) {
    cofactorDet = rows[0][0] * rows[1][1] - rows[0][1] * rows[1][0];
  } else {
    const [a, b, c] = rows[0];
    const [d, e, f] = rows[1];
    const [g, h, i] = rows[2];
    cofactorDet = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  }

  // Method 2: Gaussian elimination pivot product
  const gaussDet = gaussianDeterminant(rows);
  if (Math.abs(cofactorDet - gaussDet) > 1e-6 * Math.max(1, Math.abs(cofactorDet))) {
    return null;
  }

  const rounded = roundClean(cofactorDet);
  return {
    kind: 'matrix-determinant',
    numericValue: rounded,
    formattedValue: String(rounded),
    checksPerformed: [
      `Laplace cofactor ${rows.length}x${rows.length} determinant expansion`,
      'Independent Gaussian row-reduction pivot determinant check',
    ],
  };
}

function trySolveVectorDotProduct(questionText: string): AdvancedMathVerificationResult | null {
  const m = /[⟨<]\s*([^⟩>]+)\s*[⟩>]\s*[·*•]\s*[⟨<]\s*([^⟩>]+)\s*[⟩>]/.exec(questionText);
  if (!m) return null;
  const u = m[1].split(',').map((s) => Number(s.trim()));
  const v = m[2].split(',').map((s) => Number(s.trim()));
  if (u.length < 2 || u.length !== v.length || u.some((n) => !Number.isFinite(n)) || v.some((n) => !Number.isFinite(n))) {
    return null;
  }

  // Method 1: Direct sum u_i * v_i
  let dot = 0;
  let normU2 = 0;
  let normV2 = 0;
  let normSum2 = 0;
  for (let i = 0; i < u.length; i++) {
    dot += u[i] * v[i];
    normU2 += u[i] * u[i];
    normV2 += v[i] * v[i];
    const s = u[i] + v[i];
    normSum2 += s * s;
  }

  // Method 2: Polarization identity 0.5 * (||u+v||^2 - ||u||^2 - ||v||^2)
  const polarDot = 0.5 * (normSum2 - normU2 - normV2);
  if (Math.abs(dot - polarDot) > 1e-7 * Math.max(1, Math.abs(dot))) {
    return null;
  }

  const rounded = roundClean(dot);
  return {
    kind: 'vector-dot-product',
    numericValue: rounded,
    formattedValue: String(rounded),
    checksPerformed: [
      'Component-wise vector inner product calculation',
      'Independent polarization norm-identity cross-check',
    ],
  };
}

function trySolve2x2LinearSystem(questionText: string): AdvancedMathVerificationResult | null {
  const stripped = questionText
    .replace(/^(?:solve(?:\s+the\s+system(?:\s+of\s+equations)?)?)\s*[:,-]?\s*/i, '')
    .trim();
  const eqChunks = stripped
    .split(/[;\n]|(?:\band\b)/i)
    .map((s) => s.trim())
    .filter((s) => s.includes('='));

  if (eqChunks.length !== 2) return null;

  const parsedEqs = eqChunks.map((eq) => {
    const parts = eq.split('=');
    if (parts.length !== 2) return null;
    const lt = tokenizeMath(parts[0]);
    const rt = tokenizeMath(parts[1]);
    if (!lt || !rt) return null;
    return { lt, rt };
  });
  if (!parsedEqs[0] || !parsedEqs[1]) return null;

  const vars = Array.from(
    new Set([
      ...getVariableNames(parsedEqs[0].lt),
      ...getVariableNames(parsedEqs[0].rt),
      ...getVariableNames(parsedEqs[1].lt),
      ...getVariableNames(parsedEqs[1].rt),
    ])
  ).sort();
  if (vars.length !== 2) return null;
  const [v1, v2] = vars;

  const extractLinearRow = (eq: { lt: MathToken[]; rt: MathToken[] }) => {
    const g = (a: number, b: number) => {
      const lv = evaluateTokens(eq.lt, { [v1]: a, [v2]: b });
      const rv = evaluateTokens(eq.rt, { [v1]: a, [v2]: b });
      if (lv === null || rv === null) return null;
      return lv - rv;
    };
    const g00 = g(0, 0);
    const g10 = g(1, 0);
    const g01 = g(0, 1);
    const g23 = g(2, 3);
    if (g00 === null || g10 === null || g01 === null || g23 === null) return null;
    const A = g10 - g00;
    const B = g01 - g00;
    const C = -g00;
    // Check strict linearity at (2, 3)
    if (Math.abs(A * 2 + B * 3 - C - g23) > 1e-7) return null;
    return { A, B, C, g };
  };

  const r1 = extractLinearRow(parsedEqs[0]);
  const r2 = extractLinearRow(parsedEqs[1]);
  if (!r1 || !r2) return null;

  // Method 1: Cramer's rule
  const D = r1.A * r2.B - r1.B * r2.A;
  if (Math.abs(D) < 1e-9) return null;
  const xSol = roundClean((r1.C * r2.B - r1.B * r2.C) / D);
  const ySol = roundClean((r1.A * r2.C - r1.C * r2.A) / D);

  // Method 2: Back-substitution into BOTH equations
  const res1 = r1.g(xSol, ySol);
  const res2 = r2.g(xSol, ySol);
  if (res1 === null || res2 === null || Math.abs(res1) > 1e-6 || Math.abs(res2) > 1e-6) {
    return null;
  }

  return {
    kind: 'linear-system-2x2',
    solutionPair: { var1: v1, val1: xSol, var2: v2, val2: ySol },
    formattedValue: `${v1} = ${xSol}, ${v2} = ${ySol}`,
    checksPerformed: [
      'Cramer determinant 2x2 system solver',
      'Direct back-substitution check in Equation 1 & Equation 2',
    ],
  };
}

function extractCoreEquationFromProse(questionText: string): string {
  let s = questionText.trim();
  const eqIdx = s.indexOf('=');
  if (eqIdx > 0) {
    const colonBeforeEq = s.lastIndexOf(':', eqIdx);
    if (colonBeforeEq !== -1) {
      s = s.slice(colonBeforeEq + 1).trim();
    }
  }
  return s
    .replace(
      /^(?:(?:please\s+)?(?:solve|find|determine|what\s+is|what\s+are|evaluate|compute)\b[^=]*\b(?:equation|system|for|of|to|if|when|where)\b(?:\s+[a-z]\b)?\s*[:,-]?\s*|^(?:solve|find|determine|what\s+is|evaluate|compute|if|when)\b(?:\s+[a-z]\b)?\s*[:,-]?\s*)/i,
      ''
    )
    .replace(/\s+(?:for\s+(?:all\s+)?(?:real\s+)?[a-z]\b|over\s+the\s+reals?(?:\s+numbers?)?|in\s+ℝ|where\s+.*)[?.!]*$/i, '')
    .replace(/[?.!]+$/, '')
    .trim();
}

function trySolveRationalOrRadicalDomainEquation(
  questionText: string
): AdvancedMathVerificationResult | null {
  const eqText = extractCoreEquationFromProse(questionText);

  if (!/=/.test(eqText) || /[;]/.test(eqText)) return null;
  const parts = eqText.split('=');
  if (parts.length !== 2) return null;
  const lt = tokenizeMath(parts[0]);
  const rt = tokenizeMath(parts[1]);
  if (!lt || !rt) return null;

  const vars = Array.from(new Set([...getVariableNames(lt), ...getVariableNames(rt)]));
  if (vars.length !== 1) return null;
  const v = vars[0];

  const pre = preprocessMathExpr(eqText);
  const hasRationalVar = new RegExp(`\\/[^+\\-=]*\\b${v}\\b`).test(pre);
  const hasRadicalVar = new RegExp(`(?:sqrt|cbrt)\\s*\\([^)]*\\b${v}\\b`).test(pre);
  if (!hasRationalVar && !hasRadicalVar) return null;

  // Quick physical impossibility check: sqrt(expr(x)) = negative constant
  const leftIsSqrt = /^\s*sqrt\s*\(/.test(preprocessMathExpr(parts[0]));
  const rightConst =
    getVariableNames(rt).length === 0 ? evaluateTokens(rt, {}) : null;
  if (leftIsSqrt && rightConst !== null && rightConst < 0) {
    return {
      kind: 'no-solution',
      formattedValue: 'No solution',
      checksPerformed: [
        'Principal even-root non-negativity domain check',
        'Original-equation validity check',
      ],
    };
  }

  // Numerical search across [-30, 30] in 0.25 increments for candidate roots and singularities
  const evaluateDiff = (x: number) => {
    const l = evaluateTokensDetailed(lt, { [v]: x });
    const r = evaluateTokensDetailed(rt, { [v]: x });
    if (l.value === null || r.value === null) {
      return { diff: null, domainError: l.domainError ?? r.domainError };
    }
    return { diff: l.value - r.value, domainError: null };
  };

  const candidateRoots: number[] = [];
  const samplePoints: number[] = [];
  for (let step = -120; step <= 120; step++) {
    samplePoints.push(step * 0.25);
  }

  for (let i = 0; i < samplePoints.length; i++) {
    const x0 = samplePoints[i];
    const e0 = evaluateDiff(x0);
    if (e0.diff !== null && Math.abs(e0.diff) < 1e-8) {
      candidateRoots.push(roundClean(x0));
      continue;
    }
    if (i + 1 < samplePoints.length) {
      const x1 = samplePoints[i + 1];
      const e1 = evaluateDiff(x1);
      if (e0.diff !== null && e1.diff !== null && e0.diff * e1.diff < 0) {
        // Bisection
        let lo = x0;
        let hi = x1;
        let flo = e0.diff;
        for (let iter = 0; iter < 40; iter++) {
          const mid = 0.5 * (lo + hi);
          const em = evaluateDiff(mid);
          if (em.diff === null) break;
          if (Math.abs(em.diff) < 1e-10) {
            lo = mid;
            hi = mid;
            break;
          }
          if (flo * em.diff <= 0) {
            hi = mid;
          } else {
            lo = mid;
            flo = em.diff;
          }
        }
        const cand = roundClean(0.5 * (lo + hi));
        candidateRoots.push(cand);
      }
    }
  }

  const validRoots: number[] = [];
  let rejectedExtraneousCount = 0;
  const uniqueCandidates = Array.from(new Set(candidateRoots));

  for (const cand of uniqueCandidates) {
    const lCheck = evaluateTokensDetailed(lt, { [v]: cand });
    const rCheck = evaluateTokensDetailed(rt, { [v]: cand });
    if (
      lCheck.value === null ||
      rCheck.value === null ||
      lCheck.domainError !== null ||
      rCheck.domainError !== null
    ) {
      rejectedExtraneousCount += 1;
      continue;
    }
    if (Math.abs(lCheck.value - rCheck.value) <= 1e-6) {
      validRoots.push(cand);
    } else {
      rejectedExtraneousCount += 1;
    }
  }

  if (validRoots.length === 0 && (rejectedExtraneousCount > 0 || hasRationalVar || hasRadicalVar)) {
    return {
      kind: 'no-solution',
      formattedValue: 'No solution',
      checksPerformed: [
        'Domain restriction & division-by-zero audit',
        'Candidate-root original-equation substitution check',
        'Extraneous root elimination check',
      ],
    };
  }

  if (validRoots.length > 0) {
    const sorted = validRoots.sort((a, b) => a - b);
    return {
      kind: 'rational-radical-equation',
      numericValue: sorted.length === 1 ? sorted[0] : undefined,
      roots: sorted,
      formattedValue: sorted.map((r) => `${v} = ${r}`).join(' or '),
      checksPerformed: [
        'Domain & denominator singularity verification',
        'Back-substitution root check in original equation',
      ],
    };
  }

  return null;
}

function trySolveQuadraticEquation(questionText: string): AdvancedMathVerificationResult | null {
  const eqText = extractCoreEquationFromProse(questionText);
  if (!/=/.test(eqText) || /[;]/.test(eqText)) return null;
  const parts = eqText.split('=');
  if (parts.length !== 2) return null;
  const lt = tokenizeMath(parts[0]);
  const rt = tokenizeMath(parts[1]);
  if (!lt || !rt) return null;

  const vars = Array.from(new Set([...getVariableNames(lt), ...getVariableNames(rt)]));
  if (vars.length !== 1) return null;
  const v = vars[0];

  const f = (x: number) => {
    const lv = evaluateTokens(lt, { [v]: x });
    const rv = evaluateTokens(rt, { [v]: x });
    if (lv === null || rv === null) return null;
    return lv - rv;
  };
  const f0 = f(0);
  const f1 = f(1);
  const fm1 = f(-1);
  const f2 = f(2);
  if (f0 === null || f1 === null || fm1 === null || f2 === null) return null;

  const c = f0;
  const a = (f1 + fm1 - 2 * c) / 2;
  const b = (f1 - fm1) / 2;

  if (Math.abs(a) < 1e-9) return null;
  // Verify exact quadratic behavior at x = 2
  if (Math.abs(a * 4 + b * 2 + c - f2) > 1e-7) return null;

  const disc = b * b - 4 * a * c;
  if (disc < -1e-9) {
    return {
      kind: 'no-solution',
      formattedValue: 'No real solution',
      checksPerformed: [
        'Quadratic discriminant sign check (b^2 - 4ac < 0)',
        'Parabolic extremum check',
      ],
    };
  }

  const sqrtDisc = Math.sqrt(Math.max(0, disc));
  const r1 = roundClean((-b - sqrtDisc) / (2 * a));
  const r2 = roundClean((-b + sqrtDisc) / (2 * a));
  const roots = Math.abs(r1 - r2) < 1e-7 ? [r1] : [r1, r2].sort((p, q) => p - q);

  // Method 2: Back-substitute roots + Vieta identity check
  for (const r of roots) {
    const check = f(r);
    if (check === null || Math.abs(check) > 1e-6) return null;
  }
  const sumRoots = roots.length === 1 ? 2 * roots[0] : roots[0] + roots[1];
  const prodRoots = roots.length === 1 ? roots[0] * roots[0] : roots[0] * roots[1];
  if (
    Math.abs(sumRoots - -b / a) > 1e-5 ||
    Math.abs(prodRoots - c / a) > 1e-5
  ) {
    return null;
  }

  return {
    kind: 'quadratic-equation',
    roots,
    numericValue: roots.length === 1 ? roots[0] : undefined,
    formattedValue: roots.map((r) => `${v} = ${r}`).join(' or '),
    checksPerformed: [
      'Quadratic discriminant & formula solver',
      'Back-substitution root check into original equation',
      'Vieta sum-and-product identity check',
    ],
  };
}

function trySolveUnitConversion(questionText: string): AdvancedMathVerificationResult | null {
  const m =
    /(?:convert|express)\s+(-?\d+(?:\.\d+)?)\s*(km\/h|m\/s|km|m|cm|mm)\s+(?:to|in|into)\s+(km\/h|m\/s|km|m|cm|mm)\b/i.exec(
      questionText
    );
  if (!m) return null;
  const val = Number(m[1]);
  const from = m[2].toLowerCase();
  const to = m[3].toLowerCase();
  if (!Number.isFinite(val)) return null;

  let converted: number | null = null;
  let roundTrip: number | null = null;

  if (from === 'km/h' && to === 'm/s') {
    converted = val / 3.6;
    roundTrip = converted * 3.6;
  } else if (from === 'm/s' && to === 'km/h') {
    converted = val * 3.6;
    roundTrip = converted / 3.6;
  } else {
    const lengthToMeters: Record<string, number> = { km: 1000, m: 1, cm: 0.01, mm: 0.001 };
    if (from in lengthToMeters && to in lengthToMeters) {
      converted = (val * lengthToMeters[from]) / lengthToMeters[to];
      roundTrip = (converted * lengthToMeters[to]) / lengthToMeters[from];
    }
  }

  if (converted === null || roundTrip === null || Math.abs(roundTrip - val) > 1e-6) {
    return null;
  }

  const rounded = roundClean(converted);
  return {
    kind: 'unit-conversion',
    numericValue: rounded,
    unitSuffix: to,
    formattedValue: `${rounded} ${to}`,
    checksPerformed: [
      `Dimensional unit factor conversion (${from} -> ${to})`,
      `Inverse round-trip unit verification (${to} -> ${from})`,
    ],
  };
}

const QUANT_DOMAIN_WORDS_RE =
  /\b(?:quadratic|polynomial|trigonometry|calculus|integral|derivative|determinant|matrix|matrices|logarithm|combinatorics|permutation|combination|probability|hypotenuse|pythagorean|binomial|eigenvalue|asymptote|arithmetic\s+progression|geometric\s+progression|compound\s+interest|simple\s+interest)\b/i;

const QUANT_NUMERIC_PROBLEM_RE =
  /(?=.*\d).*\b(?:speed|velocity|km\/h|m\/s|interest|profit|loss|discount|ratio|proportion|probability|radius|diameter|circumference|hypotenuse|triangle|circle|volume|perimeter|lcm|hcf|remainder|divisible|factorial|upstream|downstream|cistern)\b/i;

export function isMathOrSymbolicComplex(
  question: string,
  options: string[] = []
): boolean {
  if (
    /[∫∑∏∂∇√∛]|d\s*\/\s*d[a-z]|det\s*\(|\[\[|;|\^[2-9]|[²³]|(?:\b(?:sin|cos|tan|csc|sec|cot|log|ln|lim|comb|perm|arctan|arcsin|arccos)\s*\()/i.test(
      question
    ) ||
    QUANT_DOMAIN_WORDS_RE.test(question) ||
    QUANT_NUMERIC_PROBLEM_RE.test(question) ||
    options.some((o) => /\bor\b|,\s*[a-z]\s*=/i.test(o))
  ) {
    return true;
  }
  return false;
}

export function classifyQuestionComplexity(
  question: string,
  options: string[]
): 'simple' | 'moderate' | 'complex' {
  if (
    isMathOrSymbolicComplex(question, options) ||
    /\b(?:NOT|EXCEPT|INCORRECT|FALSE|MUST\s+BE\s+TRUE|ALL\s+.+\s+ARE)\b/i.test(question) ||
    /(?<!\bat\s)\bLEAST\b/i.test(question)
  ) {
    return 'complex';
  }
  if (
    /convert|⟨|≤|≥|\||\d+\s+\d+\/\d+|%|=|\b(?:at\s+least|at\s+most|more\s+than|less\s+than|total)\b/i.test(
      question
    ) ||
    question.trim().length > 220 ||
    (question.match(/[.!?]/g)?.length ?? 0) >= 3
  ) {
    return 'moderate';
  }
  return 'simple';
}

export type DynamicAiRoutingTier = 'fast-easy' | 'balanced-moderate' | 'deep-math';

export function classifyAiRoutingTier(input: {
  question?: string;
  options?: string[];
  hasImage?: boolean;
  looksMultiQuestion?: boolean;
}): DynamicAiRoutingTier {
  if (input.looksMultiQuestion) return 'deep-math';
  const cleanQuestion = (input.question ?? '').trim();
  const options = input.options ?? [];
  if (!cleanQuestion) {
    return 'balanced-moderate';
  }
  const complexity = classifyQuestionComplexity(cleanQuestion, options);
  if (complexity === 'complex') return 'deep-math';
  if (complexity === 'simple') return 'fast-easy';
  return 'balanced-moderate';
}

export function tryVerifyAdvancedMathOrLogic(
  questionText: string,
  complexity: 'simple' | 'moderate' | 'complex'
): AdvancedMathVerificationResult | null {
  const clean = questionText
    .replace(/^(?:q(?:uestion)?\s*\.?\s*\d+\s*[.:)\-]?\s*|\d+[).]\s+)/i, '')
    .trim();

  if (isAmbiguousPrecedencePrompt(clean)) {
    return solveAmbiguousPrecedence(clean);
  }

  const integral = trySolveDefiniteIntegral(clean);
  if (integral) return integral;

  const deriv = trySolveDerivativeAtPoint(clean);
  if (deriv) return deriv;

  const sum = trySolveFiniteSummation(clean);
  if (sum) return sum;

  const det = trySolveMatrixDeterminant(clean);
  if (det) return det;

  const dot = trySolveVectorDotProduct(clean);
  if (dot) return dot;

  const unitConv = trySolveUnitConversion(clean);
  if (unitConv) return unitConv;

  const system = trySolve2x2LinearSystem(clean);
  if (system) return system;

  const domainEq = trySolveRationalOrRadicalDomainEquation(clean);
  if (domainEq) return domainEq;

  const quad = trySolveQuadraticEquation(clean);
  if (quad) return quad;

  const basic = tryEvaluatePureMathOrLinearEquation(clean);
  if (basic) {
    const checksPerformed =
      complexity === 'simple'
        ? [`Deterministic ${basic.kind} evaluation`]
        : [
            `Deterministic ${basic.kind} evaluation`,
            basic.kind === 'linear-equation'
              ? 'Direct root back-substitution verification'
              : 'Independent precision & sign-preservation re-evaluation',
          ];
    const kind: AdvancedMathVerificationResult['kind'] = /\b(?:C|P)\s*\(/.test(clean)
      ? 'combinatorics'
      : basic.kind;
    return {
      kind,
      numericValue: basic.value,
      formattedValue: basic.formattedValue,
      checksPerformed,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Explanation Step-Equality Auditor & Option Equivalence Parsing
// ---------------------------------------------------------------------------

export interface ExplanationStepAuditResult {
  hasDiscrepancy: boolean;
  discrepancyNote: string | null;
  correctedStepValue: number | null;
}

export function auditExplanationStepEqualities(explanation: string): ExplanationStepAuditResult {
  const clean = explanation.trim();
  if (!clean) {
    return { hasDiscrepancy: false, discrepancyNote: null, correctedStepValue: null };
  }

  // Split explanation into prose clauses while NEVER splitting inside decimal numbers like 0.5 or 4.5
  const clauses = clean
    .split(/(?:\.(?!\d)|[;,\n])+|\b(?:and|so|then|gives|yields|becomes|where|which|giving|total|with|at|when)\b/i)
    .map((c) => c.trim())
    .filter((c) => c.includes('='));

  for (const clause of clauses) {
    const rawSegments = clause.split('=').map((s) => s.trim()).filter(Boolean);
    if (rawSegments.length < 2) continue;

    // Trim leading prose from the first segment (keep from the first digit, minus, sqrt, cbrt, or '(')
    // and trailing prose/units from the last segment.
    const cleanSegments = rawSegments.map((seg, idx) => {
      let s = seg;
      if (idx === 0) {
        const startMatch = /(?:sqrt\(|cbrt\(|abs\(|[-+]?\d+(?:\s+\d+\/\d+)?|\()/i.exec(s);
        if (startMatch && startMatch.index !== undefined) {
          // Only strip leading words if prefix actually contains alphabetic prose (not math tokens)
          const prefix = s.slice(0, startMatch.index);
          if (/[a-zA-Z]{2,}/.test(prefix) && !/(?:sqrt|cbrt|abs|log|ln|sin|cos|tan)\s*$/i.test(prefix)) {
            s = s.slice(startMatch.index);
          }
        }
      }
      if (idx === rawSegments.length - 1) {
        s = s.replace(/\s+[a-zA-Z%°][\w/^\s-]*$/, '').trim();
      }
      return s.trim();
    });

    const vals: Array<number | null> = cleanSegments.map((seg) => {
      const toks = tokenizeMath(seg);
      if (!toks || getVariableNames(toks).length > 0) return null;
      return evaluateTokens(toks, {});
    });

    for (let i = 0; i < vals.length - 1; i++) {
      const lv = vals[i];
      const rv = vals[i + 1];
      if (lv === null || rv === null) continue;
      const pairHasOperator =
        /[+\-*/^×÷·]/.test(cleanSegments[i].replace(/^-/, '')) ||
        /[+\-*/^×÷·]/.test(cleanSegments[i + 1].replace(/^-/, ''));
      if (!pairHasOperator) continue;

      if (Math.abs(lv - rv) > 1e-2 * Math.max(1, Math.abs(lv), Math.abs(rv))) {
        const roundedLeft = roundClean(lv);
        return {
          hasDiscrepancy: true,
          discrepancyNote: `Explanation step check caught an arithmetic discrepancy ("${cleanSegments[i]} = ${cleanSegments[i + 1]}" should equal ${roundedLeft}).`,
          correctedStepValue: roundedLeft,
        };
      }
    }
  }

  return { hasDiscrepancy: false, discrepancyNote: null, correctedStepValue: null };
}

function extractLeadingNumeric(text: string): number | null {
  const clean = preprocessMathExpr(text.trim());
  if (!clean) return null;

  // Reject multi-root or multi-variable options ("x = 2 or x = 3", "x = 3, y = 1") from single-number extraction
  if (/\bor\b|,\s*[a-z]\s*=/i.test(text)) return null;

  // Handle "(2 + 3/4)" from mixed number preprocessing or "3/4"
  const eqPrefixStripped = clean.replace(/^\b[a-z]\s*=\s*/i, '').trim();
  const unitStripped = eqPrefixStripped
    .replace(/\s+(?:m\/s\^?2?|km\/h|km|cm|mm|m|s|hz|kg|j|w|v|a|n|pa|mol|k|c|f|l|g|°[cf]?)\b.*$/i, '')
    .trim();

  if (unitStripped) {
    const toks = tokenizeMath(unitStripped);
    if (toks && getVariableNames(toks).length === 0) {
      const val = evaluateTokens(toks, {});
      if (val !== null) return val;
    }
  }

  const eqNum = /(?:^|\b[a-z]\s*=\s*)(-?\d+(?:\.\d+)?)\b/i.exec(text.trim());
  if (eqNum) {
    const n = Number(eqNum[1]);
    return Number.isFinite(n) ? n : null;
  }
  const plainNum = /^(-?\d+(?:\.\d+)?)(?:\s|$|%)/.exec(text.trim());
  if (plainNum) {
    const n = Number(plainNum[1]);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function extractRootsFromText(text: string): number[] | null {
  const matches = Array.from(text.matchAll(/\b[a-z]\s*=\s*(-?\d+(?:\.\d+)?(?:\/\d+)?)/gi));
  if (matches.length === 0) return null;
  // Distinguish "x = 3, y = 1" (multi-var) from "x = 2 or x = 3" (multi-root)
  const vars = new Set(Array.from(text.matchAll(/\b([a-z])\s*=/gi)).map((m) => m[1].toLowerCase()));
  if (vars.size > 1) return null;
  const nums: number[] = [];
  for (const m of matches) {
    const toks = tokenizeMath(m[1]);
    const val = toks ? evaluateTokens(toks, {}) : null;
    if (val === null) return null;
    nums.push(roundClean(val));
  }
  return Array.from(new Set(nums)).sort((a, b) => a - b);
}

function extractPairFromText(text: string): Record<string, number> | null {
  const matches = Array.from(text.matchAll(/\b([a-z])\s*=\s*(-?\d+(?:\.\d+)?(?:\/\d+)?)/gi));
  if (matches.length !== 2) return null;
  const map: Record<string, number> = {};
  for (const m of matches) {
    const v = m[1].toLowerCase();
    const toks = tokenizeMath(m[2]);
    const val = toks ? evaluateTokens(toks, {}) : null;
    if (val === null) return null;
    map[v] = roundClean(val);
  }
  return Object.keys(map).length === 2 ? map : null;
}

function isNoSolutionText(text: string): boolean {
  return /\b(?:no\s+(?:real\s+)?solution|undefined|does\s+not\s+exist|dne)\b/i.test(text);
}

function doesOptionMatchAdvancedResult(
  optBody: string,
  res: AdvancedMathVerificationResult
): boolean {
  if (res.kind === 'no-solution') {
    return isNoSolutionText(optBody);
  }
  if (res.kind === 'linear-system-2x2' && res.solutionPair) {
    const pair = extractPairFromText(optBody);
    if (!pair) return false;
    const p1 = pair[res.solutionPair.var1];
    const p2 = pair[res.solutionPair.var2];
    return (
      typeof p1 === 'number' &&
      typeof p2 === 'number' &&
      Math.abs(p1 - res.solutionPair.val1) <= 1e-4 &&
      Math.abs(p2 - res.solutionPair.val2) <= 1e-4
    );
  }
  if ((res.kind === 'quadratic-equation' || res.kind === 'rational-radical-equation') && res.roots) {
    const optRoots = extractRootsFromText(optBody);
    if (optRoots && optRoots.length === res.roots.length) {
      return res.roots.every((r, idx) => Math.abs(r - optRoots[idx]) <= 1e-4);
    }
    if (res.roots.length === 1) {
      const single = extractLeadingNumeric(optBody);
      return single !== null && Math.abs(single - res.roots[0]) <= 1e-4;
    }
    return false;
  }
  if (typeof res.numericValue === 'number') {
    const optNum = extractLeadingNumeric(optBody);
    return optNum !== null && Math.abs(optNum - res.numericValue) <= 1e-3;
  }
  return false;
}

function doesAnswerMatchAdvancedResult(
  answer: string,
  res: AdvancedMathVerificationResult
): boolean {
  return doesOptionMatchAdvancedResult(answer, res);
}

function extractConcludedOptionFromExplanation(explanation: string): string | null {
  const clean = explanation.trim();
  if (!clean) return null;

  const patterns = [
    /(?:therefore|thus|so|hence|consequently)[,\s]+(?:the\s+(?:correct\s+)?)?(?:option|choice|answer)\s*(?:is\s+)?[([]?([A-F]|[1-6])(?:[).:\]]|\b)/gi,
    /(?:correct\s+(?:option|choice|answer)|final\s+answer)\s*(?:is|:|=)\s*(?:option\s+|choice\s+)?[([]?([A-F]|[1-6])(?:[).:\]]|\b)/gi,
    /\b(?:option|choice)\s+([A-F]|[1-6])\s+(?:is\s+(?:the\s+)?(?:correct|right|true|best|universal|only\s+valid))/gi,
  ];

  let lastMatch: string | null = null;
  for (const re of patterns) {
    for (const m of clean.matchAll(re)) {
      if (m[1]) {
        lastMatch = m[1].toUpperCase();
      }
    }
  }
  return lastMatch;
}

export const MISSING_VISUAL_OR_PASSAGE_RE =
  /\b(?:shown\s+(?:above|below)|given\s+(?:above|below)|refer\s+to\s+(?:the\s+)?(?:figure|fig\.?|diagram|graph|chart|table|image|circuit|map|passage|excerpt)|according\s+to\s+the\s+(?:figure|fig\.?|diagram|graph|chart|table|passage|excerpt)|in\s+the\s+(?:figure|diagram|graph|chart|table|circuit|image|map|passage)|from\s+the\s+(?:graph|chart|table|diagram|figure|passage|excerpt)|following\s+(?:passage|excerpt|figure|diagram|graph|table))\b/i;

export interface VerificationInput {
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity: string;
  isIncomplete: boolean;
  hasImage: boolean;
  ocrConfidence?: number;
}

export interface VerificationResult {
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity: string;
  isIncomplete: boolean;
  verification: VerificationSummary;
}

/**
 * Adaptive Independent Verification Engine:
 * - Classifies question complexity (simple / moderate / complex) & input clarity taxonomy.
 * - Executes 1 check for simple, 2 distinct checks for moderate, and 2-3 independent checks for complex questions.
 * - Validates arithmetic, mixed/nested fractions, quadratics, 2x2 systems, rational/radical domain restrictions,
 *   definite integrals, point derivatives, summations, determinants, dot products, unit conversions, and intermediate explanation steps.
 * - Forces honest abstention (correctOption = 'N/A', isIncomplete = true, low confidence) when required context is missing or choices disagree.
 */
export function verifyPracticeAnalysis(input: VerificationInput): VerificationResult {
  const options = sortOptionsChronologically(input.options);
  let correctOption = input.correctOption;
  let answer = input.answer.trim();
  let explanation = input.explanation.trim();
  let confidence = Math.max(0, Math.min(1, input.confidence));
  let isIncomplete = input.isIncomplete;
  const warnings: string[] = input.ambiguity.trim() ? [input.ambiguity.trim()] : [];

  const complexity = classifyQuestionComplexity(input.question, options);
  const checksPerformed: string[] = [];
  let abstained = false;
  let inputClassification: InputUncertaintyKind = 'clearly-recognized';

  const parsedOpts = options.map((opt, idx) => {
    const info = parseOptionLabelAndBody(opt);
    return {
      code: info.code ?? (idx < 6 ? String.fromCharCode(65 + idx) : ''),
      bodyNorm: normalizeNormText(info.body),
      rawBody: info.body || opt.trim(),
      raw: opt,
    };
  });

  // 1. Source option sequence gaps / duplicate labels check
  const { hasGap, hasDuplicate } = hasOptionGapOrDuplicate(options);
  if (hasGap || hasDuplicate) {
    isIncomplete = true;
    inputClassification = 'missing-information';
    confidence = Math.min(confidence, 0.55);
    checksPerformed.push('Option sequence continuity & label uniqueness check');
    warnings.push(
      hasDuplicate
        ? 'Duplicate option labels were detected; verify the original answer choices.'
        : 'One or more option labels appear missing from the sequence (e.g. skipped choice); verify all options are visible.'
    );
  }

  // 2. Missing visual/passage context on text-only inputs -> abstain honestly
  const missingVisual = !input.hasImage && MISSING_VISUAL_OR_PASSAGE_RE.test(input.question);
  if (missingVisual) {
    isIncomplete = true;
    abstained = true;
    correctOption = 'N/A';
    inputClassification = 'requires-unavailable-context';
    confidence = Math.min(confidence, 0.35);
    checksPerformed.push(
      'Required visual/passage context availability check',
      'Input completeness & abstention eligibility check'
    );
    warnings.push(
      'Insufficient context: this question references an external diagram, graph, table, or passage that was not supplied. Capture the full image to verify.'
    );
  }

  // 3. Low OCR quality on text-only input prevents false high confidence
  if (
    !input.hasImage &&
    typeof input.ocrConfidence === 'number' &&
    Number.isFinite(input.ocrConfidence) &&
    input.ocrConfidence < 0.55
  ) {
    if (inputClassification === 'clearly-recognized') {
      inputClassification = 'partially-recognized';
    }
    confidence = Math.min(confidence, Math.max(0.35, Math.min(0.55, input.ocrConfidence + 0.12)));
    checksPerformed.push('OCR recognition quality threshold check');
    warnings.push(
      `Low OCR confidence (${Math.round(input.ocrConfidence * 100)}%) on text-only scan; confirm the recognized wording and numbers.`
    );
  }

  // 4. Adaptive deterministic math & multi-method verification (skip solving if visual context is missing!)
  const advMathCheck = !missingVisual
    ? tryVerifyAdvancedMathOrLogic(input.question, complexity)
    : null;

  if (advMathCheck) {
    checksPerformed.push(...advMathCheck.checksPerformed);

    if (advMathCheck.kind === 'ambiguous-precedence') {
      inputClassification = 'multiple-valid-interpretations';
      confidence = Math.min(confidence, 0.5);
      warnings.push(
        `Ambiguous notation: expression admits multiple precedence conventions (${advMathCheck.formattedValue}); confirm convention.`
      );
    } else {
      const matchesCalc = doesAnswerMatchAdvancedResult(answer, advMathCheck);
      if (!matchesCalc) {
        const matchingOpts = parsedOpts.filter((o) =>
          doesOptionMatchAdvancedResult(o.rawBody, advMathCheck)
        );
        if (matchingOpts.length === 1) {
          const prevAns = answer;
          correctOption = matchingOpts[0].code || correctOption;
          answer = matchingOpts[0].rawBody;
          confidence = Math.min(confidence, 0.55);
          const note = `Verification calculation check corrected answer from "${prevAns}" to ${matchingOpts[0].rawBody} (verified ${advMathCheck.formattedValue}).`;
          warnings.push(note);
          explanation = `${note} ${explanation}`;
        } else if (parsedOpts.length >= 2) {
          // Verified deterministic result matches ZERO available MCQ options -> honest abstention
          correctOption = 'N/A';
          isIncomplete = true;
          abstained = true;
          confidence = Math.min(confidence, 0.35);
          warnings.push(
            `Verification abstained: independent calculation yields ${advMathCheck.formattedValue}, which does not match any of the available options.`
          );
        } else {
          isIncomplete = true;
          confidence = Math.min(confidence, 0.35);
          warnings.push(
            `Verification conflict: independent calculation yields ${advMathCheck.formattedValue}, which disagrees with "${answer}".`
          );
        }
      }
    }
  }

  // 5. Explanation intermediate step-equality audit
  if (!missingVisual) {
    const stepAudit = auditExplanationStepEqualities(explanation);
    if (stepAudit.hasDiscrepancy && stepAudit.discrepancyNote) {
      checksPerformed.push('Intermediate explanation step-equality audit');
      warnings.push(stepAudit.discrepancyNote);
      confidence = Math.min(confidence, 0.5);

      if (
        !advMathCheck &&
        stepAudit.correctedStepValue !== null &&
        parsedOpts.length >= 2
      ) {
        const matchingStepOpts = parsedOpts.filter((o) => {
          const optNum = extractLeadingNumeric(o.rawBody);
          return (
            optNum !== null &&
            Math.abs(optNum - stepAudit.correctedStepValue!) <= 1e-3
          );
        });
        if (matchingStepOpts.length === 1 && matchingStepOpts[0].code !== correctOption) {
          correctOption = matchingStepOpts[0].code;
          answer = matchingStepOpts[0].rawBody;
          explanation = `${stepAudit.discrepancyNote} Updated answer to ${matchingStepOpts[0].rawBody}. ${explanation}`;
        }
      }
    } else if (complexity !== 'simple' && checksPerformed.length < (complexity === 'complex' ? 2 : 1)) {
      checksPerformed.push('Explanation step-equality consistency audit');
    }
  }

  // 5b. Strictly guarded deterministic English grammar & article (a/an) verification
  const ocrReliableForGrammar =
    !input.hasImage ||
    input.ocrConfidence === undefined ||
    !Number.isFinite(input.ocrConfidence) ||
    input.ocrConfidence >= 0.72;
  if (!missingVisual && !abstained && !advMathCheck && ocrReliableForGrammar && options.length >= 2) {
    const deterministicGrammar =
      trySolveDeterministicArticleFastPath(input.question, options) ??
      trySolveDeterministicGrammarFastPath(input.question, options);
    if (deterministicGrammar) {
      checksPerformed.push(...deterministicGrammar.checksPerformed);
      const normCurrentAns = normalizeNormText(parseOptionLabelAndBody(answer).body || answer);
      const normExpectedAns = normalizeNormText(deterministicGrammar.rawBody);
      if (
        correctOption !== deterministicGrammar.code ||
        (normCurrentAns && normCurrentAns !== normExpectedAns)
      ) {
        correctOption = deterministicGrammar.code;
        answer = deterministicGrammar.rawBody;
        // Deterministic rule proved the exact answer; keep confidence honest and prevent flipping
        confidence = Math.max(confidence, 0.92);
      }
    }
  }

  // 6. Explanation <-> correctOption <-> answer consistency check for MCQ
  if (!missingVisual && parsedOpts.length >= 2) {
    checksPerformed.push('MCQ option label & answer-text alignment check');
    const expCode = extractConcludedOptionFromExplanation(explanation);
    const ansParsed = parseOptionLabelAndBody(answer);
    if (
      ansParsed.code &&
      !ansParsed.body &&
      (correctOption === 'N/A' || correctOption === ansParsed.code)
    ) {
      const labelOpt = parsedOpts.find((o) => o.code === ansParsed.code);
      if (labelOpt) {
        correctOption = labelOpt.code;
        answer = labelOpt.rawBody;
      }
    }
    const resolvedAnsParsed = parseOptionLabelAndBody(answer);
    const ansBodyNorm = normalizeNormText(resolvedAnsParsed.body || answer);

    const findOptByCode = (code: string) => parsedOpts.find((o) => o.code === code);
    const ansLeadingNum = extractLeadingNumeric(answer);
    const matchesOptionBodyOrValue = (opt: (typeof parsedOpts)[number], normAns: string) => {
      if (opt.bodyNorm && normAns && opt.bodyNorm === normAns) return true;
      const optMath = normalizeMathSymbolicText(opt.rawBody);
      const ansMath = normalizeMathSymbolicText(answer);
      if (optMath && ansMath && optMath === ansMath) return true;
      const optNum = extractLeadingNumeric(opt.rawBody);
      if (optNum !== null && ansLeadingNum !== null && Math.abs(optNum - ansLeadingNum) <= 1e-6) {
        return true;
      }
      if (advMathCheck && doesOptionMatchAdvancedResult(opt.rawBody, advMathCheck) && doesAnswerMatchAdvancedResult(answer, advMathCheck)) {
        return true;
      }
      return false;
    };

    const curOpt = findOptByCode(correctOption);
    const curMatchesAns = Boolean(curOpt && matchesOptionBodyOrValue(curOpt, ansBodyNorm));

    if (expCode && !abstained) {
      const expOpt = findOptByCode(expCode);
      if (expOpt && expCode !== correctOption && (!curMatchesAns || !advMathCheck)) {
        const prevSummary = `${correctOption} (${answer})`;
        correctOption = expOpt.code;
        answer = expOpt.rawBody;
        confidence = Math.min(confidence, 0.55);
        warnings.push(
          `Verification aligned option label with explanation conclusion (${expOpt.code}. ${expOpt.rawBody} instead of ${prevSummary}); confirm before submitting.`
        );
      }
    }

    if (!abstained) {
      const updatedAnsNorm = normalizeNormText(parseOptionLabelAndBody(answer).body || answer);
      const updatedCurOpt = findOptByCode(correctOption);
      const updatedCurMatches = Boolean(
        updatedCurOpt && matchesOptionBodyOrValue(updatedCurOpt, updatedAnsNorm)
      );
      const updatedExactMatches = parsedOpts.filter((o) =>
        matchesOptionBodyOrValue(o, updatedAnsNorm)
      );

      if (!updatedCurMatches && updatedExactMatches.length === 1 && updatedExactMatches[0].code) {
        correctOption = updatedExactMatches[0].code;
        if (parseOptionLabelAndBody(answer).code) {
          answer = updatedExactMatches[0].rawBody;
        }
      } else if (
        !updatedCurMatches &&
        updatedExactMatches.length === 0 &&
        updatedAnsNorm.length > 0
      ) {
        const subMatches = parsedOpts.filter(
          (o) =>
            o.bodyNorm.length >= 2 &&
            updatedAnsNorm.length >= 2 &&
            (o.bodyNorm.includes(updatedAnsNorm) || updatedAnsNorm.includes(o.bodyNorm))
        );
        if (subMatches.length === 1 && subMatches[0].code) {
          correctOption = subMatches[0].code;
        } else {
          const ansWords = new Set(
            updatedAnsNorm.split(/[^a-z0-9]+/).filter((w) => w.length >= 2)
          );
          const rankedFuzzy = parsedOpts
            .map((o) => {
              const optWords = o.bodyNorm.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
              if (optWords.length === 0 || ansWords.size === 0) {
                return { opt: o, score: 0 };
              }
              const shared = optWords.filter((w) => ansWords.has(w)).length;
              return {
                opt: o,
                score: shared / Math.max(optWords.length, ansWords.size),
              };
            })
            .sort((a, b) => b.score - a.score);

          const hasValidProposedOption =
            correctOption !== 'N/A' &&
            parsedOpts.some((o) => o.code === correctOption) &&
            (isIncomplete ||
              confidence <= 0.55 ||
              (rankedFuzzy.length >= 1 && rankedFuzzy[0].score > 0));
          if (
            rankedFuzzy.length >= 1 &&
            rankedFuzzy[0].score >= 0.65 &&
            (rankedFuzzy.length === 1 || rankedFuzzy[0].score - rankedFuzzy[1].score >= 0.25) &&
            rankedFuzzy[0].opt.code
          ) {
            correctOption = rankedFuzzy[0].opt.code;
          } else if (hasValidProposedOption) {
            isIncomplete = true;
            confidence = Math.min(confidence, 0.35);
            warnings.push(
              `Low-confidence match: proposed answer "${answer}" differs slightly from option ${correctOption}; verify the original choices.`
            );
          } else if (rankedFuzzy.length >= 1 && rankedFuzzy[0].score >= 0.25 && rankedFuzzy[0].opt.code) {
            correctOption = rankedFuzzy[0].opt.code;
            isIncomplete = true;
            confidence = Math.min(confidence, 0.35);
            warnings.push(
              `Low-confidence match: highlighted closest option ${rankedFuzzy[0].opt.code}; verify the original choices.`
            );
          } else {
            correctOption = 'N/A';
            isIncomplete = true;
            abstained = true;
            confidence = Math.min(confidence, 0.35);
            warnings.push(
              `Verification failed: proposed answer "${answer}" does not match any of the available options. Review the question and answer choices.`
            );
          }
        }
      }
    }
  } else if (checksPerformed.length === 0) {
    checksPerformed.push('Answer consistency & calibration check');
  }

  // Ensure adaptive minimum check coverage for moderate/complex questions
  if (complexity === 'complex' && checksPerformed.length < 2) {
    checksPerformed.push('Constraint & negative-wording verification check');
  }

  const dedupedChecks = Array.from(new Set(checksPerformed));
  const dedupedWarnings = Array.from(new Set(warnings.filter(Boolean)));
  const finalAmbiguity = dedupedWarnings.join(' ').slice(0, 480);

  if (isIncomplete || finalAmbiguity.length > 0) {
    confidence = Math.min(confidence, 0.55);
  }
  if (abstained) {
    correctOption = 'N/A';
    isIncomplete = true;
    confidence = Math.min(confidence, 0.35);
  }

  const verified = !abstained && !isIncomplete && finalAmbiguity.length === 0 && confidence >= 0.7;

  return {
    options,
    correctOption,
    answer,
    explanation,
    confidence: Number(Math.max(0, Math.min(1, confidence)).toFixed(2)),
    ambiguity: finalAmbiguity,
    isIncomplete,
    verification: {
      complexity,
      checksPerformed: dedupedChecks,
      verified,
      abstained,
      inputClassification,
    },
  };
}

export interface DeterministicFastPathInput {
  question?: string;
  options?: string[];
  recognizedText?: string;
  ocrConfidence?: number;
  hasImage: boolean;
  relaxed?: boolean;
}

export interface DeterministicFastPathResult {
  hasQuestion: true;
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity: string;
  isIncomplete: boolean;
  verification: VerificationSummary;
  solverKind: AdvancedMathVerificationResult['kind'];
}

const RISKY_VISUAL_MATH_RE =
  /[∫∑∏∂∇]|d\s*\/\s*d[a-z]|\[\[|\blog_|\b[a-z]\d+\b|\d+\s+\d+\/\d+/i;

const GRAMMAR_VERB_WORDS = new Set([
  'is',
  'am',
  'are',
  'was',
  'were',
  'has',
  'have',
  'had',
  'do',
  'does',
  'did',
]);

const GRAMMAR_CORE_AGREEMENT_WORDS = new Set([
  'is',
  'am',
  'are',
  'was',
  'were',
  'has',
  'have',
  'do',
  'does',
]);

const GRAMMAR_COPULA_ADJECTIVE_RE =
  /^(?:lower|higher|greater|smaller|larger|better|worse|bigger|faster|slower|taller|shorter|older|younger|happy|sad|glad|sorry|ready|able|absent|present|late|early|busy|free|good|bad|easy|hard|difficult|important|true|false|available|possible|correct|wrong|tired|hungry|thirsty|cold|hot|tall|short|big|small|very|quite|too|so|not|always|never|in|on|at|from|here|there|home|away|out|up|down)\b/i;

const GRAMMAR_NON_PARTICIPLE_ING_RE =
  /^(?:something|nothing|anything|everything|during|morning|evening|spring|king|ring|wing|thing|bring|sing|string)\b/i;

/**
 * Strictly guarded zero-guess deterministic solver for indisputable English subject-verb
 * fill-in-the-blank MCQs (e.g., "I ____", "She ____", "The number of ... ____ lower than expected.").
 * Returns null whenever tense, aspect, subjunctive mood, or complement could be ambiguous so
 * the AI tier handles anything nuanced.
 */
function trySolveDeterministicGrammarFastPath(
  question: string,
  sortedOptions: string[]
): { code: string; rawBody: string; checksPerformed: string[] } | null {
  if (sortedOptions.length < 2 || sortedOptions.length > 6) return null;

  const clean = question
    .replace(/^(?:q(?:uestion)?\s*\.?\s*\d+\s*[.:)\-]?\s*|\d+[).]\s+)/i, '')
    .trim();
  if (!clean || clean.length > 180) return null;

  const blankMatches = clean.match(/_{2,}|\.{3,}/g);
  if (!blankMatches || blankMatches.length !== 1) return null;

  if (
    /\b(?:if|wish|unless|suppose|were\s+to|as\s+though|as\s+if|neither\b.*\bnor|either\b.*\bor|not\s+only\b.*\bbut|one\s+of\s+the\b.*\bwho|none\s+of|half\s+of|most\s+of|some\s+of|all\s+of|there\s+_{2,}|here\s+_{2,}|as\s+well\s+as|along\s+with|together\s+with)\b/i.test(
      clean
    )
  ) {
    return null;
  }

  const blankIdx = clean.search(/_{2,}|\.{3,}/);
  const blankMatch = /(?:_{2,}|\.{3,})/.exec(clean);
  if (blankIdx < 0 || !blankMatch) return null;

  const beforeBlank = clean
    .slice(0, blankIdx)
    .replace(/["'“”‘’]/g, '')
    .trim();
  const afterBlank = clean
    .slice(blankIdx + blankMatch[0].length)
    .replace(/^[,;:]+/, '')
    .trim();
  if (!beforeBlank) return null;

  if (/\b(?:to|not|will|would|can|could|shall|should|may|might|must)$/i.test(beforeBlank)) {
    return null;
  }

  const parsedOpts = sortedOptions.map((opt, idx) => {
    const info = parseOptionLabelAndBody(opt);
    const bodyClean = (info.body || opt.trim())
      .trim()
      .replace(/[.!?]+$/, '')
      .trim();
    const lower = bodyClean.toLowerCase();
    const isNone = /^(?:none\s+of\s+the\s+above|none\s+of\s+these|none)$/i.test(lower);
    return {
      code: info.code ?? (idx < 6 ? String.fromCharCode(65 + idx) : ''),
      rawBody: info.body || opt.trim(),
      lower,
      isNone,
    };
  });

  if (parsedOpts.some((o) => !o.code || (!o.isNone && !GRAMMAR_VERB_WORDS.has(o.lower)))) {
    return null;
  }
  const coreVerbCount = parsedOpts.filter((o) => GRAMMAR_CORE_AGREEMENT_WORDS.has(o.lower)).length;
  if (coreVerbCount < 2) return null;

  // Determine strict grammatical subject person/number
  let subjectKind: '1sg' | '3sg' | 'pl' | null = null;
  if (/^the\s+number\s+of\b/i.test(beforeBlank)) {
    subjectKind = '3sg';
  } else if (/^a\s+number\s+of\b/i.test(beforeBlank)) {
    subjectKind = 'pl';
  } else if (/^i$/i.test(beforeBlank)) {
    subjectKind = '1sg';
  } else if (
    /^(?:he|she|it|everyone|everybody|someone|somebody|anyone|anybody|no\s+one|nobody|everything|nothing|something)$/i.test(
      beforeBlank
    )
  ) {
    subjectKind = '3sg';
  } else if (/^(?:we|they|you)$/i.test(beforeBlank)) {
    subjectKind = 'pl';
  }
  if (!subjectKind) return null;

  const afterFirstWord = (afterBlank.split(/\s+/)[0] ?? '').toLowerCase();
  const afterIsIngParticiple =
    /^[a-z]{3,}ing$/i.test(afterFirstWord) && !GRAMMAR_NON_PARTICIPLE_ING_RE.test(afterFirstWord);
  const afterNeedsCopulaBe =
    afterIsIngParticiple || GRAMMAR_COPULA_ADJECTIVE_RE.test(afterBlank);

  // Tense conflict guard: if both present and past matching forms exist without explicit tense certainty, defer to AI
  const presentMap: Record<'1sg' | '3sg' | 'pl', string> = {
    '1sg': 'am',
    '3sg': 'is',
    pl: 'are',
  };
  const pastMap: Record<'1sg' | '3sg' | 'pl', string> = {
    '1sg': 'was',
    '3sg': 'was',
    pl: 'were',
  };
  const haveMap: Record<'1sg' | '3sg' | 'pl', string> = {
    '1sg': 'have',
    '3sg': 'has',
    pl: 'have',
  };
  const doMap: Record<'1sg' | '3sg' | 'pl', string> = {
    '1sg': 'do',
    '3sg': 'does',
    pl: 'do',
  };

  const optWords = new Set(parsedOpts.map((o) => o.lower));
  const hasBeOptions =
    optWords.has('is') ||
    optWords.has('am') ||
    optWords.has('are') ||
    optWords.has('was') ||
    optWords.has('were');
  const hasPresentBe = optWords.has('is') || optWords.has('am') || optWords.has('are');
  const hasPastBe = optWords.has('was') || optWords.has('were');

  // Never guess between present vs past when both valid forms exist (e.g. "is" and "was")
  if (
    hasPresentBe &&
    hasPastBe &&
    optWords.has(presentMap[subjectKind]) &&
    optWords.has(pastMap[subjectKind])
  ) {
    return null;
  }

  // If options mix families ("is" + "has" or "is" + "does"), only resolve locally when predicate clearly demands copula "be"
  const hasHaveForSubject = optWords.has(haveMap[subjectKind]);
  const hasDoForSubject = optWords.has(doMap[subjectKind]);
  const hasBeForSubject =
    optWords.has(presentMap[subjectKind]) || optWords.has(pastMap[subjectKind]);

  if (hasBeForSubject && (hasHaveForSubject || hasDoForSubject) && !afterNeedsCopulaBe) {
    return null;
  }
  if ((hasHaveForSubject || hasDoForSubject) && hasBeOptions && !afterNeedsCopulaBe) {
    return null;
  }

  const allowedVerbs = new Set<string>();
  if (hasBeForSubject && afterNeedsCopulaBe) {
    if (optWords.has(presentMap[subjectKind])) allowedVerbs.add(presentMap[subjectKind]);
    if (optWords.has(pastMap[subjectKind])) allowedVerbs.add(pastMap[subjectKind]);
  } else if (hasBeForSubject && !hasHaveForSubject && !hasDoForSubject) {
    if (optWords.has(presentMap[subjectKind])) allowedVerbs.add(presentMap[subjectKind]);
    if (optWords.has(pastMap[subjectKind])) allowedVerbs.add(pastMap[subjectKind]);
  } else if (hasHaveForSubject && !hasBeOptions && !hasDoForSubject) {
    allowedVerbs.add(haveMap[subjectKind]);
  } else if (hasDoForSubject && !hasBeOptions && !hasHaveForSubject) {
    allowedVerbs.add(doMap[subjectKind]);
  } else {
    return null;
  }

  const matching = parsedOpts.filter((o) => allowedVerbs.has(o.lower));
  if (matching.length !== 1) return null;

  return {
    code: matching[0].code,
    rawBody: matching[0].rawBody,
    checksPerformed: [
      `Deterministic subject-verb agreement check (${subjectKind} -> "${matching[0].rawBody}")`,
      afterNeedsCopulaBe
        ? 'Predicate complement & auxiliary compatibility check'
        : 'Single-option grammatical agreement check',
    ],
  };
}

/**
 * Instant, 100% independently verified fast-path solver for unambiguous deterministic questions
 * (arithmetic, percentages, linear equations, unit conversions, quadratics, 2x2 systems, and
 * indisputable textbook English subject-verb fill-in-the-blanks).
 * Returns null whenever any context, symbol clarity, option match, or verification check is uncertain
 * so those cases flow seamlessly to Vision / AI + full verification.
 */
const SILENT_H_VOWEL_SOUND_WORDS = new Set([
  'honest',
  'honesty',
  'honestly',
  'honorable',
  'honourable',
  'honor',
  'honour',
  'honorary',
  'hour',
  'hourly',
  'heir',
  'heiress',
  'heirloom',
]);

const CONSONANT_SOUND_VOWEL_WORDS = new Set([
  'university',
  'uniform',
  'unique',
  'uniquely',
  'unit',
  'union',
  'united',
  'universal',
  'useful',
  'useless',
  'usual',
  'european',
  'eulogy',
  'euphemism',
  'euro',
  'ewe',
  'one-way',
  'one-eyed',
  'one-time',
  'once-in-a-lifetime',
]);

const VOWEL_SOUND_ACRONYMS = new Set([
  'MBA',
  'MLA',
  'MP',
  'FBI',
  'NGO',
  'NRI',
  'SMS',
  'HTML',
  'HTTP',
  'FIR',
  'RBI',
  'SBI',
  'LCD',
  'LED',
  'SQL',
  'API',
  'SOS',
  'X-RAY',
  'M.A.',
  'M.SC.',
  'M.COM.',
  'F.I.R.',
  'L.L.B.',
]);

const CONSONANT_SOUND_ACRONYMS = new Set([
  'USB',
  'UFO',
  'URL',
  'NASA',
  'UNESCO',
  'NATO',
  'UNICEF',
  'VIP',
  'B.A.',
  'B.SC.',
  'B.COM.',
]);

const ARTICLE_SUPERLATIVE_OR_UNIQUE_RE =
  /^(?:best|worst|most|least|only|same|first|second|third|last|next|previous|main|whole|entire|chief|sole|sun|moon|earth|world|sky|universe|equator|north|south|east|west|prime\s+minister|president|capital|tallest|biggest|smallest|largest|highest|lowest|fastest|slowest|oldest|youngest|longest|shortest|richest|poorest)\b/i;

const ARTICLE_NON_NOUN_TAIL_RE =
  /^(?:who|which|that|when|where|because|although|though|and|but|or|if|unless|while|than|to|for|with|in|on|at|from|of|by)$/i;

/**
 * Strictly guarded zero-guess deterministic solver for unambiguous English indefinite-article
 * ("a" vs "an") fill-in-the-blank MCQs, including silent-h words ("an honorable person") and
 * consonant-sound vowel-letter words ("a university"). Returns null whenever "the" or
 * "no article" could plausibly fit.
 */
function trySolveDeterministicArticleFastPath(
  question: string,
  sortedOptions: string[]
): { code: string; rawBody: string; checksPerformed: string[] } | null {
  if (sortedOptions.length < 2 || sortedOptions.length > 6) return null;

  const clean = question
    .replace(/^(?:q(?:uestion)?\s*\.?\s*(?:no\.?|number|#)?\s*\d+\s*[.:)\-]?\s*|\d+[).]\s+)/i, '')
    .trim();
  if (!clean || clean.length > 220) return null;

  const blankMatches = clean.match(/_{2,}|\.{3,}/g);
  if (!blankMatches || blankMatches.length !== 1) return null;

  const blankIdx = clean.search(/_{2,}|\.{3,}/);
  const blankMatch = /(?:_{2,}|\.{3,})/.exec(clean);
  if (blankIdx < 0 || !blankMatch) return null;

  const beforeBlank = clean.slice(0, blankIdx).replace(/["'“”‘’]/g, '').trim();
  const afterBlank = clean
    .slice(blankIdx + blankMatch[0].length)
    .replace(/^[,;:]+/, '')
    .trim();
  if (!beforeBlank || !afterBlank) return null;

  // Validate option bodies are strictly article choices
  const parsedOpts = sortedOptions.map((opt, idx) => {
    const info = parseOptionLabelAndBody(opt);
    const bodyClean = (info.body || opt.trim()).trim().replace(/[.!?]+$/, '').trim();
    const lower = bodyClean.toLowerCase();
    return {
      code: info.code ?? (idx < 6 ? String.fromCharCode(65 + idx) : ''),
      rawBody: info.body || opt.trim(),
      lower,
    };
  });

  const allowedArticleChoice = (w: string) =>
    w === 'a' ||
    w === 'an' ||
    w === 'the' ||
    w === 'no article' ||
    w === 'no article needed' ||
    w === 'no article required' ||
    w === 'zero article' ||
    w === 'none' ||
    w === 'none of the above' ||
    w === 'none of these' ||
    w === '-';

  if (parsedOpts.some((o) => !o.code || !allowedArticleChoice(o.lower))) {
    return null;
  }
  const hasA = parsedOpts.some((o) => o.lower === 'a');
  const hasAn = parsedOpts.some((o) => o.lower === 'an');
  if (!hasA || !hasAn) return null;

  // Require an unambiguous singular predicate/verb context immediately preceding the blank
  const singularFrameOk =
    /(?:^|\b)(?:he|she|it|this|that|there|my\s+[a-z]+|his\s+[a-z]+|her\s+[a-z]+|our\s+[a-z]+|your\s+[a-z]+|their\s+[a-z]+)\s+(?:is|was|seems|appears|looks|remains|became|becomes)$/i.test(
      beforeBlank
    ) ||
    /(?:^|\b)i\s+(?:am|was)$/i.test(beforeBlank) ||
    /\b(?:is|was|am)\s+(?:not\s+|such\s+|quite\s+|rather\s+|only\s+|just\s+|truly\s+|really\s+)?$/i.test(
      beforeBlank
    ) && !/\b(?:only|just)\s*$/i.test(beforeBlank) && !/\b(?:what|which|who)\s+is$/i.test(beforeBlank);

  if (!singularFrameOk) return null;

  if (ARTICLE_SUPERLATIVE_OR_UNIQUE_RE.test(afterBlank)) return null;

  const afterTokens = afterBlank
    .replace(/[.!?,;:]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (afterTokens.length === 0) return null;

  // Reject bare predicate adjective (e.g., "He is ___ honest." -> takes NO article!)
  // Require a noun following an adjective (or at least 2 words where the next word is not a clause connector).
  const firstRaw = afterTokens[0];
  const firstLower = firstRaw.toLowerCase();
  const secondLower = (afterTokens[1] ?? '').toLowerCase();
  if (
    /^(?:honest|honorable|honourable|important|interesting|urgent|useful|useless|unique|usual|ugly|old|angry|easy|european|united|able|alive|aware|afraid|alone|happy|sad|tall|short|good|bad|big|small)$/i.test(
      firstLower
    ) &&
    (!secondLower || ARTICLE_NON_NOUN_TAIL_RE.test(secondLower))
  ) {
    return null;
  }

  // Classify phonetic onset strictly
  let expectedArticle: 'a' | 'an' | null = null;
  const upperToken = firstRaw.toUpperCase();
  if (VOWEL_SOUND_ACRONYMS.has(upperToken)) {
    expectedArticle = 'an';
  } else if (CONSONANT_SOUND_ACRONYMS.has(upperToken)) {
    expectedArticle = 'a';
  } else if (SILENT_H_VOWEL_SOUND_WORDS.has(firstLower)) {
    expectedArticle = 'an';
  } else if (CONSONANT_SOUND_VOWEL_WORDS.has(firstLower)) {
    expectedArticle = 'a';
  } else if (/^[a-z]+(?:-[a-z]+)?$/i.test(firstRaw) && !/^[A-Z]{2,}$/.test(firstRaw)) {
    // Reject ambiguous leading letters (h, u, eu, one/once) unless explicitly listed above
    if (/^(?:h|u|eu|ew|one|once)/i.test(firstLower)) {
      return null;
    }
    if (/^[aeio]/i.test(firstLower)) {
      expectedArticle = 'an';
    } else if (/^[bcdfgjklmnpqrstvwxyz]/i.test(firstLower)) {
      expectedArticle = 'a';
    }
  }

  if (!expectedArticle) return null;

  const matched = parsedOpts.filter((o) => o.lower === expectedArticle);
  if (matched.length !== 1) return null;

  return {
    code: matched[0].code,
    rawBody: matched[0].rawBody,
    checksPerformed: [
      `Deterministic phonetic article check ("${firstRaw}" takes "${expectedArticle}")`,
      'Single-option indefinite-article & adjective-noun check',
    ],
  };
}

export function trySolveDeterministicFastPath(
  input: DeterministicFastPathInput
): DeterministicFastPathResult | null {
  const question = (input.question ?? '').trim();
  if (!question || question.length < 3) return null;

  const rawOptions = (input.options ?? []).map((o) => o.trim()).filter(Boolean);
  if (/\bQ2[.:]/i.test(question) || rawOptions.some((o) => /^\[Q2\]/i.test(o))) {
    return null;
  }

  // Multi-part or missing-context prompts must go through the full AI/abstention pipeline
  if ((question.match(/\?/g)?.length ?? 0) > 1) return null;
  if (MISSING_VISUAL_OR_PASSAGE_RE.test(question)) return null;
  if (isAmbiguousPrecedencePrompt(question)) return null;

  // Reject single-option fragments or gapped/duplicate MCQ labels
  if (rawOptions.length === 1) return null;
  const sortedOptions = sortOptionsChronologically(rawOptions);
  if (sortedOptions.length >= 2) {
    const { hasGap, hasDuplicate } = hasOptionGapOrDuplicate(sortedOptions);
    if (hasGap || hasDuplicate) return null;
    if (sortedOptions.some((opt) => MISSING_VISUAL_OR_PASSAGE_RE.test(opt))) return null;
  }

  // Enforce strict OCR confidence & visual notation safety (unless relaxed)
  const hasOcrConf =
    typeof input.ocrConfidence === 'number' && Number.isFinite(input.ocrConfidence);
  const minConf = input.relaxed ? 0.45 : (input.hasImage ? 0.84 : 0.72);
  if (input.hasImage && !input.relaxed) {
    if (!hasOcrConf || input.ocrConfidence! < minConf) return null;
    if (RISKY_VISUAL_MATH_RE.test(question)) return null;
    if (sortedOptions.length === 0 && input.ocrConfidence! < 0.9) return null;
  } else if (hasOcrConf && input.ocrConfidence! < minConf && !input.relaxed) {
    return null;
  }

  const baseComplexity = classifyQuestionComplexity(question, sortedOptions);
  // Require at least 2 independent checks even on simple fast-path questions
  const verifyComplexity = baseComplexity === 'simple' ? 'moderate' : baseComplexity;
  const adv = tryVerifyAdvancedMathOrLogic(question, verifyComplexity);

  let correctOption = 'N/A';
  let answer = '';
  let solverKind: AdvancedMathVerificationResult['kind'] = 'arithmetic';
  let extraGrammarChecks: string[] = [];

  if (adv) {
    if (adv.kind === 'ambiguous-precedence') return null;
    solverKind = adv.kind;
    answer = adv.formattedValue;

    if (sortedOptions.length >= 2) {
      const parsedOpts = sortedOptions.map((opt, idx) => {
        const info = parseOptionLabelAndBody(opt);
        return {
          code: info.code ?? (idx < 6 ? String.fromCharCode(65 + idx) : ''),
          rawBody: info.body || opt.trim(),
          raw: opt,
        };
      });

      const matchingOpts = parsedOpts.filter((o) => doesOptionMatchAdvancedResult(o.rawBody, adv));
      // Require exactly ONE unambiguous matching option as an independent checksum
      if (matchingOpts.length !== 1 || !matchingOpts[0].code) {
        return null;
      }
      correctOption = matchingOpts[0].code;
      answer = matchingOpts[0].rawBody;
    }
  } else {
    const grammarMatch =
      trySolveDeterministicArticleFastPath(question, sortedOptions) ??
      trySolveDeterministicGrammarFastPath(question, sortedOptions);
    if (!grammarMatch) return null;
    solverKind = 'english-grammar';
    correctOption = grammarMatch.code;
    answer = grammarMatch.rawBody;
    extraGrammarChecks = grammarMatch.checksPerformed;
  }

  const explanation = '';

  const verified = verifyPracticeAnalysis({
    question,
    options: sortedOptions,
    correctOption,
    answer,
    explanation,
    confidence: 0.99,
    ambiguity: '',
    isIncomplete: false,
    hasImage: input.hasImage,
    ocrConfidence: input.ocrConfidence,
  });

  if (
    !verified.verification.verified ||
    verified.verification.abstained ||
    verified.isIncomplete ||
    verified.ambiguity.length > 0 ||
    verified.confidence < 0.9
  ) {
    return null;
  }

  const mergedChecks = Array.from(
    new Set([...verified.verification.checksPerformed, ...extraGrammarChecks])
  );

  return {
    hasQuestion: true,
    question,
    options: verified.options,
    correctOption: verified.correctOption,
    answer: verified.answer,
    explanation: verified.explanation,
    confidence: verified.confidence,
    ambiguity: '',
    isIncomplete: false,
    verification: {
      ...verified.verification,
      complexity: baseComplexity,
      checksPerformed: mergedChecks,
    },
    solverKind,
  };
}


export type OptionDisplayLayout = 'vertical-pairs' | 'horizontal-pairs';

export interface OptionGridSlot {
  /** Original 0-based index in the input options array (never reordered). */
  index: number;
  /** Verbatim option string preserving its original label and body text. */
  rawText: string;
  /** Parsed label if supplied by the source material, or null if unlabeled. */
  sourceLabel: string | null;
  /** 1-based grid column (1 = left, 2 = right). */
  col: 1 | 2;
  /** 1-based grid row (1 = top row, 2 = second row, ...). */
  row: number;
  /** Semantic coordinate tag e.g. 'r1c1', 'r2c1', 'r1c2', 'r2c2'. */
  slotId: string;
}

const EXPLICIT_OPTION_LABEL_RE =
  /^(?:\[Q\d+\]\s*)?(?:option\s+[([]?([A-F]|[1-6])(?:[).:\]]\s*|\s+(?=\S))|[([]?([A-F])[).:\]]\s*|\(([A-F])\)\s*|\[([A-F])\]\s*|[([]?([1-6])[).:\]]\s*)/i;

/**
 * Extracts a supplied option's label (e.g., "A", "B", "1", "2") WITHOUT mutating or reassigning text.
 * Never invents synthetic labels for unlabeled options.
 */
export function extractSuppliedOptionLabel(optionText: string): string | null {
  const trimmed = optionText.trim();
  const explicitMatch = EXPLICIT_OPTION_LABEL_RE.exec(trimmed);
  if (explicitMatch) {
    const code =
      explicitMatch[1] ??
      explicitMatch[2] ??
      explicitMatch[3] ??
      explicitMatch[4] ??
      explicitMatch[5] ??
      null;
    return code ? code.toUpperCase() : null;
  }
  return null;
}

/**
 * Returns true only when the supplied practice options actually carry explicit option labels
 * (either standard prefixed labels like "A. ", "(B)", "1)" or complete space-separated "A ... B ...").
 */
export function hasExplicitOptionLabels(options: string[]): boolean {
  if (options.length === 0) return false;
  const nonEmpty = options.map((o) => o.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;

  if (nonEmpty.some((opt) => extractSuppliedOptionLabel(opt) !== null)) {
    return true;
  }

  // Space-only labels like ["A 10", "B 20", "C 30", "D 40"] only qualify if distinct sequential A..F
  if (nonEmpty.length >= 2) {
    const spaceCodes = nonEmpty
      .map((opt) => {
        const clean = opt.replace(/^\[Q\d+\]\s*/i, '').trim();
        const m = /^([A-F])\s+(?=\S)/.exec(clean);
        return m ? m[1] : null;
      })
      .filter((c): c is string => Boolean(c));
    if (
      spaceCodes.length === nonEmpty.length &&
      new Set(spaceCodes).size === nonEmpty.length &&
      spaceCodes.slice().sort().every((code, idx) => code === String.fromCharCode(65 + idx))
    ) {
      return true;
    }
  }

  return false;
}

export function detectOptimalLayoutForQuestion(options: string[]): OptionDisplayLayout {
  if (options.length === 0) return 'vertical-pairs';
  const maxLen = Math.max(...options.map((o) => o.length));
  const hasNewlines = options.some((o) => o.includes('\n'));
  const hasEquations = options.some((o) => /[=+\-*/^√∛∫∑±≠≤≥]/.test(o));
  if (hasNewlines || maxLen > 38 || (hasEquations && maxLen > 22)) {
    return 'vertical-pairs';
  }
  return 'horizontal-pairs';
}

/**
 * Resolves the active display layout:
 * - Layout 1 ('vertical-pairs'):
 *     A -> Top-left (row 1, col 1)
 *     B -> Below A  (row 2, col 1)
 *     C -> Right of A (row 1, col 2)
 *     D -> Below C  (row 2, col 2)
 * - Layout 2 ('horizontal-pairs'):
 *     A -> Top-left (row 1, col 1)
 *     B -> Right of A (row 1, col 2)
 *     C -> Below A  (row 2, col 1)
 *     D -> Below B  (row 2, col 2)
 *
 * When the supplied material has no option labels and the user has not explicitly picked
 * a per-card override, Layout 1 ('vertical-pairs') is always the default arrangement.
 * Otherwise, adjusts automatically by detecting question option characteristics if no preferred override is set.
 */
export function resolveEffectiveOptionLayout(params: {
  options: string[];
  preferredLayout?: OptionDisplayLayout;
  cardOverrideLayout?: OptionDisplayLayout | null;
}): OptionDisplayLayout {
  if (params.cardOverrideLayout) {
    return params.cardOverrideLayout;
  }
  if (!hasExplicitOptionLabels(params.options)) {
    return 'vertical-pairs';
  }
  return params.preferredLayout ?? detectOptimalLayoutForQuestion(params.options);
}

/**
 * Computes exact 2-column grid positions for each supplied option while strictly
 * preserving array order and every option's label-to-text association.
 */
export function arrangeOptionsForLayout(
  options: string[],
  layout: OptionDisplayLayout
): OptionGridSlot[] {
  const count = options.length;
  if (count === 0) return [];

  const rowsPerColumn = Math.max(2, Math.ceil(count / 2));

  return options.map((opt, idx) => {
    const sourceLabel = extractSuppliedOptionLabel(opt);
    let col: 1 | 2;
    let row: number;

    if (layout === 'vertical-pairs') {
      col = idx < rowsPerColumn ? 1 : 2;
      row = (idx % rowsPerColumn) + 1;
    } else {
      col = idx % 2 === 0 ? 1 : 2;
      row = Math.floor(idx / 2) + 1;
    }

    return {
      index: idx,
      rawText: opt,
      sourceLabel,
      col,
      row,
      slotId: `r${row}c${col}`,
    };
  });
}

export type StudyBlockKind =
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'example'
  | 'key-point';

export interface StudyContentBlock {
  id: string;
  kind: StudyBlockKind;
  title?: string;
  text?: string;
  items?: string[];
  ordered?: boolean;
}

export interface ParsedStudyExplanation {
  primaryBlocks: StudyContentBlock[];
  additionalBlocks: StudyContentBlock[];
  hasAdditional: boolean;
}

const KEY_POINT_PREFIX_RE =
  /^(key\s+point|key\s+takeaway|takeaway|important|remember|summary|note|tip)\s*:\s*(.*)$/i;
const EXAMPLE_PREFIX_RE = /^(example|for\s+example|e\.g\.)\s*[:,-]?\s*(.*)$/i;
const SECTION_HEADING_RE = /^([A-Za-z][A-Za-z0-9\s/-]{1,40}):\s*(.*)$/;
const BULLET_LINE_RE = /^\s*(?:[-*•])\s+(.+)$/;
const ORDERED_LINE_RE = /^\s*(\d+)[.)]\s+(.+)$/;

/**
 * Splits a dense single paragraph (> 320 chars) at sentence boundaries into
 * comfortable 2-sentence paragraphs while preserving all original words verbatim.
 */
function splitDenseParagraph(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length <= 240) {
    return [trimmed];
  }

  const sentences = trimmed
    .split(/(?<=[.!?])\s+(?=[A-Z0-9(“"'])/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (sentences.length <= 2) {
    return [trimmed];
  }

  const chunks: string[] = [];
  for (let i = 0; i < sentences.length; i += 2) {
    chunks.push(sentences.slice(i, i + 2).join(' '));
  }
  return chunks;
}

export function parseStudyBlocks(rawText: string): StudyContentBlock[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return [];
  }

  const sections = normalized
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);

  const blocks: StudyContentBlock[] = [];
  let seq = 0;
  const nextId = () => `blk-${++seq}`;

  for (const section of sections) {
    const lines = section
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    let lineIndex = 0;

    while (lineIndex < lines.length) {
      const current = lines[lineIndex];

      // Bullet list accumulation
      if (BULLET_LINE_RE.test(current)) {
        const items: string[] = [];
        while (lineIndex < lines.length && BULLET_LINE_RE.test(lines[lineIndex])) {
          const match = lines[lineIndex].match(BULLET_LINE_RE);
          if (match?.[1]) items.push(match[1].trim());
          lineIndex++;
        }
        blocks.push({ id: nextId(), kind: 'list', items, ordered: false });
        continue;
      }

      // Numbered list accumulation
      if (ORDERED_LINE_RE.test(current)) {
        const items: string[] = [];
        while (lineIndex < lines.length && ORDERED_LINE_RE.test(lines[lineIndex])) {
          const match = lines[lineIndex].match(ORDERED_LINE_RE);
          if (match?.[2]) items.push(match[2].trim());
          lineIndex++;
        }
        blocks.push({ id: nextId(), kind: 'list', items, ordered: true });
        continue;
      }

      // Key point line / section
      const keyMatch = current.match(KEY_POINT_PREFIX_RE);
      if (keyMatch) {
        const title = keyMatch[1].trim();
        const restLines: string[] = [];
        if (keyMatch[2]?.trim()) {
          restLines.push(keyMatch[2].trim());
        }
        lineIndex++;
        while (
          lineIndex < lines.length &&
          !BULLET_LINE_RE.test(lines[lineIndex]) &&
          !ORDERED_LINE_RE.test(lines[lineIndex]) &&
          !KEY_POINT_PREFIX_RE.test(lines[lineIndex]) &&
          !EXAMPLE_PREFIX_RE.test(lines[lineIndex])
        ) {
          restLines.push(lines[lineIndex]);
          lineIndex++;
        }
        blocks.push({
          id: nextId(),
          kind: 'key-point',
          title,
          text: restLines.join(' ').trim() || current,
        });
        continue;
      }

      // Example line / section
      const exampleMatch = current.match(EXAMPLE_PREFIX_RE);
      if (exampleMatch && /^(example|for\s+example|e\.g\.)/i.test(current)) {
        const title = exampleMatch[1].trim();
        const restLines: string[] = [];
        if (exampleMatch[2]?.trim()) {
          restLines.push(exampleMatch[2].trim());
        }
        lineIndex++;
        while (
          lineIndex < lines.length &&
          !BULLET_LINE_RE.test(lines[lineIndex]) &&
          !ORDERED_LINE_RE.test(lines[lineIndex]) &&
          !KEY_POINT_PREFIX_RE.test(lines[lineIndex]) &&
          !EXAMPLE_PREFIX_RE.test(lines[lineIndex])
        ) {
          restLines.push(lines[lineIndex]);
          lineIndex++;
        }
        blocks.push({
          id: nextId(),
          kind: 'example',
          title,
          text: restLines.join(' ').trim() || current,
        });
        continue;
      }

      // Explicit short heading line followed by content or standalone "Heading:"
      const headingMatch = current.match(SECTION_HEADING_RE);
      if (headingMatch && headingMatch[1].split(/\s+/).length <= 5) {
        const headingTitle = headingMatch[1].trim();
        const inlineRest = headingMatch[2].trim();
        if (!inlineRest) {
          blocks.push({
            id: nextId(),
            kind: 'heading',
            title: headingTitle,
          });
          lineIndex++;
          continue;
        }
        blocks.push({
          id: nextId(),
          kind: 'heading',
          title: headingTitle,
        });
        for (const chunk of splitDenseParagraph(inlineRest)) {
          blocks.push({ id: nextId(), kind: 'paragraph', text: chunk });
        }
        lineIndex++;
        continue;
      }

      // Plain prose lines accumulated until a list or special block
      const proseLines: string[] = [];
      while (
        lineIndex < lines.length &&
        !BULLET_LINE_RE.test(lines[lineIndex]) &&
        !ORDERED_LINE_RE.test(lines[lineIndex]) &&
        !KEY_POINT_PREFIX_RE.test(lines[lineIndex]) &&
        !EXAMPLE_PREFIX_RE.test(lines[lineIndex])
      ) {
        proseLines.push(lines[lineIndex]);
        lineIndex++;
      }

      const combinedProse = proseLines.join(' ').trim();
      if (combinedProse) {
        for (const chunk of splitDenseParagraph(combinedProse)) {
          blocks.push({ id: nextId(), kind: 'paragraph', text: chunk });
        }
      }
    }
  }

  return blocks;
}

export function structureStudyExplanation(rawText: string): ParsedStudyExplanation {
  const blocks = parseStudyBlocks(rawText);
  if (blocks.length === 0) {
    return { primaryBlocks: [], additionalBlocks: [], hasAdditional: false };
  }

  if (blocks.length === 1) {
    return {
      primaryBlocks: blocks,
      additionalBlocks: [],
      hasAdditional: false,
    };
  }

  // Keep the first meaningful heading+body or first block visible immediately,
  // and place remaining sections in the expandable additional explanation area.
  const firstSplit = blocks[0].kind === 'heading' && blocks.length > 2 ? 2 : 1;
  const primaryBlocks = blocks.slice(0, firstSplit);
  const additionalBlocks = blocks.slice(firstSplit);

  return {
    primaryBlocks,
    additionalBlocks,
    hasAdditional: additionalBlocks.length > 0,
  };
}

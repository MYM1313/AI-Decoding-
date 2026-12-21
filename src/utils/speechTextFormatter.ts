import type { PracticeResultRecord, SolvedQuestionItem } from '../types/study';
import { extractEmbeddedOptionCode, isMatchingCorrectOption } from './companionAlerts';
import { extractSuppliedOptionLabel } from './optionLayout';

export interface SpokenSegment {
  part: 'header' | 'option' | 'answer' | 'time' | 'explanation';
  text: string;
  pauseAfterMs: number;
}

export interface SpokenAnswerPlan {
  eligible: boolean;
  skipReason?: string;
  questionNumber: string | null;
  optionLabel: string | null;
  answerStatement: string;
  estimatedTimeSeconds: number | null;
  estimatedTimeText: string | null;
  explanationText: string | null;
  segments: SpokenSegment[];
  fullPreviewText: string;
}

export function formatSolvingTimeForSpeech(totalSeconds: number): string {
  const safe = Math.max(1, Math.round(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins === 0) {
    return `${secs} second${secs === 1 ? '' : 's'}`;
  }
  const minPart = `${mins} minute${mins === 1 ? '' : 's'}`;
  if (secs === 0) {
    return minPart;
  }
  return `${minPart} ${secs} second${secs === 1 ? '' : 's'}`;
}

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
  '⁻': '-',
  '⁺': '+',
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
};

const EXPLICIT_OPTION_PREFIX_RE =
  /^(?:option\s+)?[([]?([A-F]|[1-6])[).:\]]\s*/i;

export function extractQuestionNumber(questionText: string): string | null {
  const trimmed = questionText.trim();
  if (!trimmed) return null;

  // Match "Question 5", "Question number 5", "Question #5", "Q5.", "Q. 5:"
  const explicitMatch =
    /^(?:\[\s*)?(?:Question(?:\s+number|\s+no\.?|\s*#)?|Q\.?)\s*(\d{1,3})(?=\s*(?:[.):\-–\]]|\s+[A-Za-z]))/i.exec(
      trimmed
    );
  if (explicitMatch?.[1]) {
    return explicitMatch[1];
  }

  // Match leading "5. What is..." or "5) Solve..." or "(5) Which..."
  const leadingNumMatch =
    /^(?:\((\d{1,3})\)|(\d{1,3})\s*[.):])\s+(?=\S)/.exec(trimmed);
  const num = leadingNumMatch?.[1] ?? leadingNumMatch?.[2] ?? null;
  if (num) {
    return num;
  }

  return null;
}

export function stripOptionPrefix(optionText: string): string {
  const trimmed = optionText.trim();
  return trimmed.replace(EXPLICIT_OPTION_PREFIX_RE, '').trim();
}

const NON_ANSWER_ALERT_RE =
  /^(?:no question detected|your question is not (?:visible|clearly readable)|the question could not be read|question text is not visible|blank area in scan box|locked on current (?:frame|question)|unable to determine|insufficient context:|low ocr confidence|ocr confidence|verification (?:abstained|failed|conflict)|(?:the\s+)?image (?:is|appears) outside the scanner|question (?:is|appears) outside the scanner|only one answer option detected|please move to the next question|move to the next question)\b/i;

function isNonAnswerDiagnostic(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (NON_ANSWER_ALERT_RE.test(trimmed)) return true;
  return /\b(?:outside the scanner|low ocr confidence|ocr confidence\s*\(?\d+%?\)?)\b/i.test(
    trimmed
  );
}

export function canSpeakPracticeResult(
  result: PracticeResultRecord | null,
  _options?: { allowIncomplete?: boolean }
): {
  eligible: boolean;
  reason?: string;
} {
  if (!result) {
    return { eligible: false, reason: 'No completed answer available.' };
  }
  const rawCode = (result.correctOption ?? '').trim();
  if (/^ALERT$/i.test(rawCode)) {
    return { eligible: false, reason: 'Scanner alert is not spoken.' };
  }
  const hasMultiItems =
    Array.isArray(result.items) &&
    result.items.length >= 2 &&
    result.items.some((item) => {
      const code = (item.correctOption ?? '').trim();
      const validOpt = Boolean(code && !/^(?:N\/A|ALERT)$/i.test(code));
      const ans = (item.answer ?? '').trim();
      return validOpt || Boolean(ans && !isNonAnswerDiagnostic(ans));
    });
  const hasValidOption = Boolean(rawCode && !/^(?:N\/A|ALERT)$/i.test(rawCode));
  const answer = (result.answer ?? '').trim();
  const hasSpeakableAnswer = Boolean(answer && !isNonAnswerDiagnostic(answer));

  if (!hasMultiItems && !hasValidOption && !hasSpeakableAnswer) {
    return { eligible: false, reason: 'No answer text available to speak.' };
  }
  return { eligible: true };
}

function replaceSuperscriptRuns(text: string): string {
  return text.replace(/([A-Za-z0-9)\]])([⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+)/g, (_m, base: string, sup: string) => {
    const converted = sup
      .split('')
      .map((ch) => SUPERSCRIPT_CHAR_MAP[ch] ?? ch)
      .join('');
    if (converted === '2') return `${base} squared`;
    if (converted === '3') return `${base} cubed`;
    if (converted.startsWith('-')) {
      return `${base} to the power of negative ${converted.slice(1)}`;
    }
    return `${base} to the power of ${converted}`;
  });
}

function replaceSubscriptRuns(text: string): string {
  return text.replace(/([A-Za-z])([₀₁₂₃₄₅₆₇₈₉]+)/g, (_m, base: string, sub: string) => {
    const converted = sub
      .split('')
      .map((ch) => SUBSCRIPT_CHAR_MAP[ch] ?? ch)
      .join('');
    return `${base} ${converted}`;
  });
}

export function formatTextForSpeech(rawText: string): string {
  let text = (rawText ?? '').replace(/\r\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // Remove LaTeX inline/display delimiters while preserving contents
  text = text
    .replace(/\\\[|\\\]|\\\(|\\\)/g, ' ')
    .replace(/\$\$/g, ' ')
    .replace(/\$/g, ' ');

  // Convert common LaTeX commands before general symbol cleanup
  text = text
    .replace(/\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '$1 over $2')
    .replace(/\\sqrt\s*\{([^{}]+)\}/g, 'square root of $1')
    .replace(/\\cbrt\s*\{([^{}]+)\}/g, 'cube root of $1')
    .replace(/\\times/g, ' times ')
    .replace(/\\cdot/g, ' times ')
    .replace(/\\div/g, ' divided by ')
    .replace(/\\pm/g, ' plus or minus ')
    .replace(/\\leq/g, ' is less than or equal to ')
    .replace(/\\geq/g, ' is greater than or equal to ')
    .replace(/\\neq/g, ' is not equal to ')
    .replace(/\\approx/g, ' is approximately equal to ')
    .replace(/\\pi\b/g, ' pi ')
    .replace(/\\theta\b/g, ' theta ')
    .replace(/\\Delta\b/g, ' delta ')
    .replace(/\\Omega\b/g, ' ohms ')
    .replace(/\\infty\b/g, ' infinity ')
    .replace(/\\rightarrow|\\to\b/g, ' yields ')
    .replace(/[{}]/g, '');

  // Abbreviations
  text = text
    .replace(/\be\.g\.,?/gi, 'for example')
    .replace(/\bi\.e\.,?/gi, 'that is')
    .replace(/\bvs\.?(?=\s|$)/gi, 'versus')
    .replace(/\bapprox\.?(?=\s|$)/gi, 'approximately')
    .replace(/\betc\.?(?=\s|$)/gi, 'et cetera');

  // Compound units before slash/exponent transforms
  text = text
    .replace(/(\d)\s*m\s*\/\s*s(?:\^2|²)/gi, '$1 meters per second squared')
    .replace(/(\d)\s*m\s*\/\s*s\b/gi, '$1 meters per second')
    .replace(/(\d)\s*km\s*\/\s*h(?:r)?\b/gi, '$1 kilometers per hour')
    .replace(/(\d)\s*kg\s*\/\s*m(?:\^3|³)/gi, '$1 kilograms per cubic meter')
    .replace(/(\d)\s*g\s*\/\s*cm(?:\^3|³)/gi, '$1 grams per cubic centimeter')
    .replace(/(\d)\s*g\s*\/\s*mol\b/gi, '$1 grams per mole')
    .replace(/(\d)\s*km(?:\^2|²)/gi, '$1 square kilometers')
    .replace(/(\d)\s*cm(?:\^2|²)/gi, '$1 square centimeters')
    .replace(/(\d)\s*mm(?:\^2|²)/gi, '$1 square millimeters')
    .replace(/(\d)\s*m(?:\^2|²)(?![A-Za-z])/gi, '$1 square meters')
    .replace(/(\d)\s*cm(?:\^3|³)/gi, '$1 cubic centimeters')
    .replace(/(\d)\s*mm(?:\^3|³)/gi, '$1 cubic millimeters')
    .replace(/(\d)\s*m(?:\^3|³)(?![A-Za-z])/gi, '$1 cubic meters');

  // Temperature and angles
  text = text
    .replace(/(-?\d+(?:\.\d+)?)\s*°\s*C\b/g, '$1 degrees Celsius')
    .replace(/(-?\d+(?:\.\d+)?)\s*°\s*F\b/g, '$1 degrees Fahrenheit')
    .replace(/(-?\d+(?:\.\d+)?)\s*°/g, '$1 degrees');

  // Standalone units after numeric values
  text = text
    .replace(/(\d)\s*km\b/g, '$1 kilometers')
    .replace(/(\d)\s*cm\b/g, '$1 centimeters')
    .replace(/(\d)\s*mm\b/g, '$1 millimeters')
    .replace(/(\d)\s*nm\b/g, '$1 nanometers')
    .replace(/(\d)\s*µm\b/g, '$1 micrometers')
    .replace(/(\d)\s*kg\b/g, '$1 kilograms')
    .replace(/(\d)\s*mg\b/g, '$1 milligrams')
    .replace(/(\d)\s*mL\b/g, '$1 milliliters')
    .replace(/(\d)\s*kWh\b/gi, '$1 kilowatt hours')
    .replace(/(\d)\s*kJ\b/g, '$1 kilojoules')
    .replace(/(\d)\s*kHz\b/gi, '$1 kilohertz')
    .replace(/(\d)\s*MHz\b/gi, '$1 megahertz')
    .replace(/(\d)\s*Hz\b/gi, '$1 hertz')
    .replace(/(\d)\s*kPa\b/gi, '$1 kilopascals')
    .replace(/(\d)\s*Pa\b/g, '$1 pascals')
    .replace(/(\d)\s*atm\b/gi, '$1 atmospheres')
    .replace(/(\d)\s*mol\b/gi, '$1 moles')
    .replace(/(\d)\s*mins?\b/gi, '$1 minutes')
    .replace(/(\d)\s*hrs?\b/gi, '$1 hours')
    .replace(/(\d)\s*m\b(?![A-Za-z])/g, '$1 meters')
    .replace(/(\d)\s*s\b(?![A-Za-z])/g, '$1 seconds')
    .replace(/(\d)\s*%/g, '$1 percent')
    .replace(/(\d)\s*Ω/g, '$1 ohms');

  // Unicode superscripts & subscripts
  text = replaceSuperscriptRuns(text);
  text = replaceSubscriptRuns(text);

  // ASCII exponents: x^2, x^3, x^(n+1), 10^-3
  text = text
    .replace(/([A-Za-z0-9)\]])\s*\^\s*2\b/g, '$1 squared')
    .replace(/([A-Za-z0-9)\]])\s*\^\s*3\b/g, '$1 cubed')
    .replace(/([A-Za-z0-9)\]])\s*\^\s*\(([^)]+)\)/g, '$1 to the power of $2')
    .replace(/([A-Za-z0-9)\]])\s*\^\s*(-?\d+(?:\.\d+)?|[A-Za-z])/g, (_m, base: string, exp: string) => {
      if (exp.startsWith('-')) {
        return `${base} to the power of negative ${exp.slice(1)}`;
      }
      return `${base} to the power of ${exp}`;
    });

  // Roots
  text = text
    .replace(/∛\s*\(([^)]+)\)/g, 'cube root of $1')
    .replace(/∛\s*([A-Za-z0-9.]+)/g, 'cube root of $1')
    .replace(/√\s*\(([^)]+)\)/g, 'square root of $1')
    .replace(/√\s*([A-Za-z0-9.]+)/g, 'square root of $1');

  // Greek and math symbols
  text = text
    .replace(/π/g, ' pi ')
    .replace(/θ/g, ' theta ')
    .replace(/Δ/g, ' delta ')
    .replace(/∞/g, ' infinity ')
    .replace(/Ω/g, ' ohms ')
    .replace(/±/g, ' plus or minus ')
    .replace(/≠/g, ' is not equal to ')
    .replace(/≤/g, ' is less than or equal to ')
    .replace(/≥/g, ' is greater than or equal to ')
    .replace(/≈/g, ' is approximately equal to ')
    .replace(/×/g, ' times ')
    .replace(/÷/g, ' divided by ')
    .replace(/→/g, ' yields ')
    .replace(/⇒/g, ' implies ');

  // Numeric/algebraic fractions like 3/4 or x/2 (avoid prose word/word like "and/or")
  text = text.replace(/\b(\d+)\s*\/\s*(\d+)\b/g, '$1 over $2');
  text = text.replace(/\b([a-zA-Z])\s*\/\s*(\d+|[a-zA-Z])\b/g, '$1 over $2');
  text = text.replace(/([A-Za-z]{2,})\/([A-Za-z]{2,})/g, '$1 or $2');

  // Comparison and equality signs
  text = text
    .replace(/<=/g, ' is less than or equal to ')
    .replace(/>=/g, ' is greater than or equal to ')
    .replace(/!=/g, ' is not equal to ')
    .replace(/=/g, ' equals ')
    .replace(/</g, ' is less than ')
    .replace(/>/g, ' is greater than ')
    .replace(/\+/g, ' plus ')
    .replace(/(\w|\))\s*\*\s*(\w|\()/g, '$1 times $2');

  // Negative numbers vs subtraction ("−" or "-")
  text = text.replace(/−/g, '-');
  text = text.replace(/(\d|[A-Za-z]|\))\s+-\s+(\d|[A-Za-z]|\()/g, '$1 minus $2');
  text = text.replace(/(\d|[A-Za-z]|\))-(\d|\()/g, '$1 minus $2');
  text = text.replace(
    /(^|[\s(,:=]|equals|plus|minus|times|divided by|than|to|of|is)\s*-\s*(\d+(?:\.\d+)?|[A-Za-z](?![A-Za-z]))/g,
    '$1 negative $2'
  );

  return text.replace(/\s+/g, ' ').trim();
}

export function splitIntoSpeechChunks(text: string, maxChars = 175): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let buffer = '';

  const pushClauseSegments = (longSentence: string) => {
    const clauses = longSentence
      .split(/(?<=[,;:])\s+/)
      .map((c) => c.trim())
      .filter(Boolean);

    for (const clause of clauses) {
      if (clause.length <= maxChars) {
        if (buffer && `${buffer} ${clause}`.length <= maxChars) {
          buffer = `${buffer} ${clause}`;
        } else {
          if (buffer) chunks.push(buffer);
          buffer = clause;
        }
      } else {
        if (buffer) {
          chunks.push(buffer);
          buffer = '';
        }
        const words = clause.split(/\s+/);
        let wordLine = '';
        for (const word of words) {
          if (wordLine && `${wordLine} ${word}`.length > maxChars) {
            chunks.push(wordLine);
            wordLine = word;
          } else {
            wordLine = wordLine ? `${wordLine} ${word}` : word;
          }
        }
        if (wordLine) buffer = wordLine;
      }
    }
  };

  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      pushClauseSegments(sentence);
    } else if (buffer && `${buffer} ${sentence}`.length <= maxChars) {
      buffer = `${buffer} ${sentence}`;
    } else {
      if (buffer) chunks.push(buffer);
      buffer = sentence;
    }
  }

  if (buffer) chunks.push(buffer);
  return chunks;
}

function ensureSentenceEnding(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function resolveOptionAndStatement(params: {
  options: string[];
  correctOption?: string;
  answer: string;
}): { optionLabel: string | null; answerStatement: string } {
  const rawCode = (params.correctOption ?? '').trim();
  const hasOptionCode = Boolean(rawCode && !/^N\/A$/i.test(rawCode));
  const extractedLabel = hasOptionCode ? extractSuppliedOptionLabel(rawCode) : null;
  let cleanCode =
    extractedLabel ??
    (hasOptionCode
      ? rawCode.replace(/^[[(]|\s*[).:\]].*$/g, '').trim().toUpperCase()
      : extractEmbeddedOptionCode(params.answer));

  let matchedOptionBody = '';
  if (cleanCode && params.options.length > 0) {
    const matched = params.options.find((opt) => {
      const lbl = extractSuppliedOptionLabel(opt);
      return lbl !== null && lbl.toUpperCase() === cleanCode;
    });
    if (matched) {
      matchedOptionBody = stripOptionPrefix(matched);
    } else {
      // If options lack explicit letter prefixes, index by letter: A=0, B=1, C=2, D=3, etc.
      const charCode = cleanCode.charCodeAt(0);
      if (charCode >= 65 && charCode <= 70) {
        const idx = charCode - 65;
        if (idx < params.options.length) {
          matchedOptionBody = stripOptionPrefix(params.options[idx]);
        }
      } else if (/^[1-6]$/.test(cleanCode)) {
        const idx = Number(cleanCode) - 1;
        if (idx >= 0 && idx < params.options.length) {
          matchedOptionBody = stripOptionPrefix(params.options[idx]);
        }
      }
    }
  } else if (!cleanCode && params.options.length > 0) {
    const highlightedIdx = params.options.findIndex((opt, idx) =>
      isMatchingCorrectOption(opt, idx, params.correctOption, params.answer)
    );
    if (highlightedIdx !== -1) {
      const highlightedOpt = params.options[highlightedIdx];
      matchedOptionBody = stripOptionPrefix(highlightedOpt);
      const explicitOptLabel = extractSuppliedOptionLabel(highlightedOpt);
      cleanCode =
        explicitOptLabel ??
        (highlightedIdx < 6 ? String.fromCharCode(65 + highlightedIdx) : null);
    }
  }

  const rawAnswer = (params.answer ?? '').trim();
  const strippedAnswer = stripOptionPrefix(rawAnswer);

  let answerStatement = strippedAnswer || rawAnswer;
  const isBareEmbeddedOption =
    Boolean(cleanCode) &&
    /^(?:the\s+)?(?:correct\s+)?(?:answer|option|choice)\s*(?:is|:|-)?\s*[([]?[A-F1-6][).:\]]?\.?$/i.test(
      answerStatement
    );
  if (
    matchedOptionBody &&
    (!answerStatement ||
      answerStatement.toUpperCase() === cleanCode ||
      isBareEmbeddedOption ||
      isNonAnswerDiagnostic(answerStatement) ||
      matchedOptionBody.length > answerStatement.length ||
      /^Option\s+[A-F0-9]/i.test(answerStatement))
  ) {
    answerStatement = matchedOptionBody;
  } else if (!matchedOptionBody && isNonAnswerDiagnostic(answerStatement)) {
    answerStatement = '';
  }

  return {
    optionLabel: cleanCode,
    answerStatement,
  };
}

function buildItemSegments(
  item: Pick<SolvedQuestionItem, 'question' | 'options' | 'correctOption' | 'answer' | 'explanation'>,
  fallbackQuestionNum: string | null
): {
  questionNumber: string | null;
  optionLabel: string | null;
  answerStatement: string;
  estimatedTimeSeconds: number | null;
  estimatedTimeText: string | null;
  explanationText: string | null;
  segments: SpokenSegment[];
} {
  const questionNumber = extractQuestionNumber(item.question) ?? fallbackQuestionNum;
  const { optionLabel, answerStatement } = resolveOptionAndStatement({
    options: item.options ?? [],
    correctOption: item.correctOption,
    answer: item.answer,
  });

  const segments: SpokenSegment[] = [];
  const spokenAnswerBody = formatTextForSpeech(answerStatement);
  const answerChunks = spokenAnswerBody
    ? splitIntoSpeechChunks(ensureSentenceEnding(spokenAnswerBody), 175)
    : [];

  if (questionNumber && (optionLabel || answerChunks.length > 0)) {
    segments.push({
      part: 'header',
      text: `Question number ${questionNumber}.`,
      pauseAfterMs: 220,
    });
  }

  if (optionLabel) {
    segments.push({
      part: 'option',
      text: `The answer is Option ${optionLabel}.`,
      pauseAfterMs: answerChunks.length > 0 ? 180 : 0,
    });
  } else if (answerChunks.length > 0) {
    segments.push({
      part: 'option',
      text: 'The answer is:',
      pauseAfterMs: 140,
    });
  }

  answerChunks.forEach((chunk, idx) => {
    const isLastAnswer = idx === answerChunks.length - 1;
    segments.push({
      part: 'answer',
      text: isLastAnswer ? ensureSentenceEnding(chunk) : chunk,
      pauseAfterMs: isLastAnswer ? 0 : 120,
    });
  });

  return {
    questionNumber,
    optionLabel,
    answerStatement,
    estimatedTimeSeconds: null,
    estimatedTimeText: null,
    explanationText: null,
    segments,
  };
}

export function buildSpokenAnswerPlan(
  result: PracticeResultRecord | null,
  options?: { allowIncomplete?: boolean }
): SpokenAnswerPlan {
  const eligibility = canSpeakPracticeResult(result, options);
  if (!eligibility.eligible || !result) {
    return {
      eligible: false,
      skipReason: eligibility.reason,
      questionNumber: result ? extractQuestionNumber(result.question) : null,
      optionLabel:
        result?.correctOption && !/^(?:N\/A|ALERT)$/i.test(result.correctOption)
          ? result.correctOption.toUpperCase()
          : null,
      answerStatement: result?.answer ?? '',
      estimatedTimeSeconds: null,
      estimatedTimeText: null,
      explanationText: null,
      segments: [],
      fullPreviewText: '',
    };
  }

  if (result.items && result.items.length >= 2) {
    const allSegments: SpokenSegment[] = [];
    const previewParts: string[] = [];
    result.items.forEach((item, idx) => {
      const built = buildItemSegments(item, String(idx + 1));
      allSegments.push(...built.segments);
      if (built.segments.length > 0) {
        previewParts.push(built.segments.map((s) => s.text).join(' '));
      }
      if (idx < result.items!.length - 1 && built.segments.length > 0 && allSegments.length > 0) {
        allSegments[allSegments.length - 1].pauseAfterMs = 300;
      }
    });
    const first = buildItemSegments(result.items[0], '1');
    return {
      eligible: allSegments.length > 0,
      questionNumber: first.questionNumber,
      optionLabel: first.optionLabel,
      answerStatement: result.items.map((it) => it.answer).join(' · '),
      estimatedTimeSeconds: null,
      estimatedTimeText: null,
      explanationText: null,
      segments: allSegments,
      fullPreviewText: previewParts.join(' '),
    };
  }

  const single = buildItemSegments(
    {
      question: result.question,
      options: result.options ?? [],
      correctOption: result.correctOption,
      answer: result.answer,
      explanation: result.explanation,
    },
    null
  );

  return {
    eligible: single.segments.length > 0,
    questionNumber: single.questionNumber,
    optionLabel: single.optionLabel,
    answerStatement: single.answerStatement,
    estimatedTimeSeconds: null,
    estimatedTimeText: null,
    explanationText: null,
    segments: single.segments,
    fullPreviewText: single.segments.map((s) => s.text).join(' '),
  };
}

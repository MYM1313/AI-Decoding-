import type { AnalysisMode, ParsedMcqQuestion } from '../types/study.ts';
import { isDistractionOrUiLine, normalizePracticeText } from './mcqParser.ts';
import type { FrameVisibilityStatus } from '../services/vision/scanGeometry.ts';

export type SubmissionValidationCode =
  | 'VALID'
  | 'EMPTY_INPUT'
  | 'UNREADABLE_SYMBOLS'
  | 'REPEATED_NOISE'
  | 'UI_CHROME_ONLY'
  | 'INSUFFICIENT_QUESTION'
  | 'BLANK_IMAGE'
  | 'BLURRY_IMAGE'
  | 'NO_READABLE_QUESTION';

export interface TextSubmissionValidationResult {
  valid: boolean;
  code: SubmissionValidationCode;
  reason: string;
}

export interface ImageScanReadinessResult {
  ready: boolean;
  code: SubmissionValidationCode;
  category: 'blank-or-dark' | 'glare' | 'lens-fog-or-blur' | 'unreadable-question' | 'text-mode-unreadable';
  title: string;
  message: string;
  guidance: string;
}

const QUESTION_SIGNAL_WORD_RE =
  /\b(?:what|which|who|whom|whose|when|where|why|how|solve|calculate|find|determine|identify|select|choose|explain|evaluate|simplify|compute|prove|state|convert|name|define|compare|list|true or false|fill in|not|except|incorrect|least|closest|equals?|value of)\b/i;

const VISUAL_MATH_OR_KEYWORD_RE =
  /[=+\-*/^√∛∜∫∑∏∂∇±≤≥≠≈]|(?:\b(?:find|solve|calculate|evaluate|figure|diagram|graph|chart|table|triangle|circle|angle|value|area|perimeter|speed|velocity|force|what|which|option|choose|select)\b)/i;

const INLINE_OPTION_MARKER_RE = /(?:^|\s)[(\[]?(?:[A-Fa-f]|[1-6])[).:\]]\s+\S/;

/**
 * Validates that a manual or OCR text submission contains a readable practice question
 * rather than whitespace, punctuation noise, repeated characters, single filler tokens,
 * or browser/UI chrome.
 */
export function validatePracticeTextSubmission(input: {
  question?: string;
  options?: string[];
  recognizedText?: string;
}): TextSubmissionValidationResult {
  const rawQuestion = (input.question ?? '')
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ')
    .trim();
  const cleanOptions = Array.isArray(input.options)
    ? input.options.map((o) => (typeof o === 'string' ? o.trim() : '')).filter(Boolean)
    : [];

  if (!rawQuestion) {
    return {
      valid: false,
      code: 'EMPTY_INPUT',
      reason: 'No question detected. Enter or scan a readable practice question before submitting.',
    };
  }

  const lines = rawQuestion
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length > 0 && cleanOptions.length < 2 && lines.every((line) => isDistractionOrUiLine(line))) {
    return {
      valid: false,
      code: 'UI_CHROME_ONLY',
      reason: 'Only headers, clocks, or navigation text were detected — no readable practice question found.',
    };
  }

  const withoutUrls = rawQuestion.replace(/https?:\/\/\S+/gi, ' ').trim();
  const alphaChars = (withoutUrls.match(/[a-zA-Z]/g) ?? []).length;
  const digitChars = (withoutUrls.match(/\d/g) ?? []).length;
  const alphaNumChars = alphaChars + digitChars;

  if (alphaNumChars === 0) {
    return {
      valid: false,
      code: 'UNREADABLE_SYMBOLS',
      reason: 'No readable question detected. Only punctuation or blank symbols were found.',
    };
  }

  // Reject repeated-character spam like "aaaaaa", "111111", "abcabc" when single glyph dominates
  const compactAlphaNum = withoutUrls.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (compactAlphaNum.length >= 5) {
    const uniqueChars = new Set(compactAlphaNum).size;
    if (uniqueChars <= 2 && cleanOptions.length < 2) {
      return {
        valid: false,
        code: 'REPEATED_NOISE',
        reason: 'Unreadable repeated characters detected. Enter a valid practice question.',
      };
    }
  }

  const hasMathCue =
    (/[=+\-*/^√∛∜∫∑∏≤≥≠≈×÷]/.test(withoutUrls) &&
      (digitChars >= 1 || /\b[a-z]\b/i.test(withoutUrls))) ||
    /\b\d+(?:\.\d+)?\s*%\s*of\s+\d+/i.test(withoutUrls) ||
    /\d\s*\/\s*\d/.test(withoutUrls);

  if (alphaNumChars < (hasMathCue ? 2 : 4)) {
    return {
      valid: false,
      code: 'INSUFFICIENT_QUESTION',
      reason: 'Question text is too short or incomplete. Enter a readable question or equation.',
    };
  }

  const hasExplicitPromptCue =
    /\?/.test(withoutUrls) ||
    /_{2,}|\[blank\]/i.test(withoutUrls) ||
    cleanOptions.length >= 2 ||
    hasMathCue ||
    QUESTION_SIGNAL_WORD_RE.test(withoutUrls);

  const words = normalizePracticeText(withoutUrls)
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (cleanOptions.length < 2) {
    // Reject pure numeric strings like "123456" or single stray words like "hello"
    if (alphaChars === 0 && !hasMathCue) {
      return {
        valid: false,
        code: 'INSUFFICIENT_QUESTION',
        reason: 'Only numbers were detected without an equation or answer choices.',
      };
    }

    if (words.length <= 1 && !hasMathCue) {
      return {
        valid: false,
        code: 'INSUFFICIENT_QUESTION',
        reason: 'Please submit a complete practice question (more than a single word).',
      };
    }

    // Require either a question/math signal OR a descriptive multi-word prompt (>= 3 words, >= 12 alnum chars)
    if (!hasExplicitPromptCue && (words.length < 3 || alphaNumChars < 12)) {
      return {
        valid: false,
        code: 'INSUFFICIENT_QUESTION',
        reason: 'No readable practice question detected. Include a question, equation, or answer choices.',
      };
    }
  }

  return {
    valid: true,
    code: 'VALID',
    reason: '',
  };
}

/**
 * Validates that a captured video frame or uploaded image actually contains
 * enough readable text/question signal before allowing a Vision AI API request.
 * Prevents wasting Vision tokens on blank pages, walls, covered cameras, or textless photos.
 */
export function validateImageScanReadiness(params: {
  isBlankFrame: boolean;
  visibilityStatus: FrameVisibilityStatus;
  mode: AnalysisMode;
  parsed: ParsedMcqQuestion | null;
  triggerSource: 'auto-pick' | 'manual' | 'upload';
}): ImageScanReadinessResult {
  const { isBlankFrame, visibilityStatus, mode, parsed, triggerSource } = params;

  if (isBlankFrame) {
    if (visibilityStatus === 'dark') {
      return {
        ready: false,
        code: 'BLANK_IMAGE',
        category: 'blank-or-dark',
        title: 'Camera Covered or Too Dark',
        message:
          'No question detected because the image is too dark or covered. Improve lighting and try again.',
        guidance: 'Frame luminance is near zero.',
      };
    }
    if (visibilityStatus === 'glare') {
      return {
        ready: false,
        code: 'BLANK_IMAGE',
        category: 'glare',
        title: 'Heavy Glare or Overexposed Image',
        message:
          'No readable question detected due to bright glare or blank exposure. Tilt slightly and try again.',
        guidance: 'Strong glare or solid white washout detected across the scan region.',
      };
    }
    return {
      ready: false,
      code: 'BLANK_IMAGE',
      category: 'blank-or-dark',
      title: 'Blank Image — No Question Visible',
      message:
        'No readable question detected. This frame or image appears blank.',
      guidance: 'Scan region has near-zero visual contrast.',
    };
  }

  if (
    visibilityStatus === 'fog-or-severe-blur' &&
    !(parsed?.isValidPracticeQuestion && parsed.confidence >= 0.65)
  ) {
    return {
      ready: false,
      code: 'BLURRY_IMAGE',
      category: 'lens-fog-or-blur',
      title: 'Image Too Blurry to Read',
      message:
        'No readable question detected because the image is heavily blurred. Hold steady or upload a clearer photo.',
      guidance: 'Edge sharpness is below readable threshold.',
    };
  }

  if (mode === 'text-only' && !parsed?.isValidPracticeQuestion) {
    return {
      ready: false,
      code: 'NO_READABLE_QUESTION',
      category: 'text-mode-unreadable',
      title: 'No Readable Question Detected',
      message:
        parsed?.validationError ||
        'No readable question detected in Text-Only mode. Align a clear question or switch to Smart Hybrid.',
      guidance: 'Local OCR did not find a valid practice question in this frame.',
    };
  }

  // In Smart Hybrid / Vision-backed scans where OCR executed, reject images that have
  // zero question structure and virtually no readable alphanumeric/math text
  // (e.g. blank patterned paper, desk/wall photo, random non-text image, solid graphic).
  if (mode !== 'vision-fallback' && parsed && !parsed.isValidPracticeQuestion) {
    const filteredLines = (parsed.rawText || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !isDistractionOrUiLine(line));
    const meaningfulText = filteredLines.join(' ').trim();
    const alphaNumCount = (meaningfulText.match(/[a-zA-Z0-9]/g) ?? []).length;
    const realWords = meaningfulText
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 2);
    const hasOptionMarkers = INLINE_OPTION_MARKER_RE.test(meaningfulText);
    const hasMathOrPromptKeyword = VISUAL_MATH_OR_KEYWORD_RE.test(meaningfulText);

    const hasEnoughVisualPromptSignal =
      hasOptionMarkers ||
      (hasMathOrPromptKeyword && alphaNumCount >= 5) ||
      (alphaNumCount >= 12 && realWords.length >= 2) ||
      (triggerSource === 'upload' && alphaNumCount >= 10 && parsed.confidence >= 0.35);

    if (!hasEnoughVisualPromptSignal) {
      return {
        ready: false,
        code: 'NO_READABLE_QUESTION',
        category: 'unreadable-question',
        title: 'No Question Detected in Image',
        message:
          'No readable practice question was found in this image. Capture or upload an image with visible question text.',
        guidance: 'Local OCR found insufficient readable words, options, or math expressions to submit to Vision AI.',
      };
    }
  }

  return {
    ready: true,
    code: 'VALID',
    category: 'unreadable-question',
    title: '',
    message: '',
    guidance: '',
  };
}

/**
 * Inspects real PNG / GIF binary headers from base64 image payloads to reject
 * tiny blank/degenerate images (e.g. 1x1 blank PNGs or <24px placeholders)
 * without rejecting synthetic non-image strings used in isolated backend unit tests.
 */
export function inspectDecodedImageDimensions(
  base64: string,
  mimeType: string
): { valid: boolean; reason?: string } {
  const clean = base64.trim();
  if (!clean) {
    return { valid: false, reason: 'Empty image payload.' };
  }

  // Decode only up to first 48 chars (~36 bytes) for header inspection
  const headerSlice = clean.slice(0, 64);
  let bytes: Uint8Array;
  try {
    if (typeof Buffer !== 'undefined') {
      bytes = Buffer.from(headerSlice, 'base64');
    } else {
      const bin = atob(headerSlice);
      bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    }
  } catch {
    return { valid: false, reason: 'Invalid base64 image encoding.' };
  }

  // PNG magic: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16..19 height@20..23
  if (
    mimeType === 'image/png' &&
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const width =
      ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const height =
      ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    if (width < 24 || height < 24) {
      return {
        valid: false,
        reason: `Image is too small (${width}x${height}px) to contain a readable practice question.`,
      };
    }
  }

  // GIF magic: GIF87a / GIF89a, width@6..7 height@8..9 little-endian
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    const width = bytes[6] | (bytes[7] << 8);
    const height = bytes[8] | (bytes[9] << 8);
    if (width < 24 || height < 24) {
      return {
        valid: false,
        reason: `Image is too small (${width}x${height}px) to contain a readable practice question.`,
      };
    }
  }

  return { valid: true };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSignatureFromGrayscale } from './sceneChangeDetector';
import {
  assessFrameQualityFromSignature,
  AutoCameraOptimizer,
  computeHonestOcrConfidencePercent,
} from './autoCameraOptimizer';
import type { ParsedMcqQuestion } from '../../types/study';

function makeSyntheticTextSignature(params: {
  width?: number;
  height?: number;
  region?: { x0: number; y0: number; x1: number; y1: number };
  inkContrast?: number;
  blurry?: boolean;
}) {
  const w = params.width ?? 96;
  const h = params.height ?? 72;
  const pixels = new Uint8Array(w * h);
  pixels.fill(225);

  const r = params.region ?? { x0: 20, y0: 16, x1: 76, y1: 56 };
  const contrast = params.inkContrast ?? 170;

  for (let y = r.y0; y < r.y1; y++) {
    for (let x = r.x0; x < r.x1; x++) {
      const isStroke = (y % 4 === 0 || y % 4 === 1) && (x % 3 === 0);
      if (isStroke) {
        pixels[y * w + x] = Math.max(10, 225 - contrast);
      }
    }
  }

  if (params.blurry) {
    const blurred = new Uint8Array(w * h);
    blurred.set(pixels);
    for (let pass = 0; pass < 3; pass++) {
      const src = new Uint8Array(blurred);
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          blurred[i] = Math.round(
            (src[i] * 2 + src[i - 1] + src[i + 1] + src[i - w] + src[i + w]) / 6
          );
        }
      }
    }
    return buildSignatureFromGrayscale(blurred, w, h);
  }

  return buildSignatureFromGrayscale(pixels, w, h);
}

const VALID_PARSED: ParsedMcqQuestion = {
  question: 'What is the derivative of x squared?',
  options: ['A) 2x', 'B) x', 'C) x^2', 'D) 2'],
  rawText: 'What is the derivative of x squared?\nA) 2x B) x C) x^2 D) 2',
  normalizedText: 'what is the derivative of x squared a 2x b x c x2 d 2',
  fingerprint: 'fp_derivative_x_squared',
  confidence: 0.92,
  isValidPracticeQuestion: true,
  isUncertain: false,
  isIncomplete: false,
  uncertaintyReasons: [],
};

test('assessFrameQualityFromSignature detects blur, low resolution, and locates text focus point', () => {
  const crispBottomRight = makeSyntheticTextSignature({
    region: { x0: 54, y0: 42, x1: 90, y1: 66 },
    inkContrast: 175,
    blurry: false,
  });
  const crispQ = assessFrameQualityFromSignature(crispBottomRight, 1280, 720, 1);
  assert.ok(crispQ.qualityScore >= 65, `Expected high quality score, got ${crispQ.qualityScore}`);
  assert.ok(crispQ.textFocusPoint.x > 0.58 && crispQ.textFocusPoint.y > 0.58);
  assert.ok(!crispQ.issues.includes('blur'));

  const blurryTopLeft = makeSyntheticTextSignature({
    region: { x0: 8, y0: 8, x1: 42, y1: 30 },
    inkContrast: 85,
    blurry: true,
  });
  const blurryQ = assessFrameQualityFromSignature(blurryTopLeft, 640, 480, 2.5);
  assert.ok(blurryQ.issues.includes('blur'));
  assert.ok(blurryQ.issues.includes('low-resolution'));
  assert.ok(blurryQ.qualityScore < crispQ.qualityScore);
});

test('computeHonestOcrConfidencePercent never fabricates 100% confidence under uncertainty', () => {
  assert.equal(
    computeHonestOcrConfidencePercent({
      rawConfidence: 0.999,
      parsed: { ...VALID_PARSED, isUncertain: true },
      imageQualityPercent: 95,
      visibilityStatus: 'clear',
    }),
    86
  );

  assert.equal(
    computeHonestOcrConfidencePercent({
      rawConfidence: 0.995,
      parsed: VALID_PARSED,
      imageQualityPercent: 85,
      visibilityStatus: 'clear',
    }),
    99
  );

  assert.equal(
    computeHonestOcrConfidencePercent({
      rawConfidence: 1.0,
      parsed: VALID_PARSED,
      imageQualityPercent: 94,
      visibilityStatus: 'clear',
    }),
    100
  );

  assert.equal(
    computeHonestOcrConfidencePercent({
      rawConfidence: 0.9,
      parsed: VALID_PARSED,
      imageQualityPercent: 10,
      visibilityStatus: 'glare',
    }),
    0
  );
});

test('AutoCameraOptimizer autofocuses blurry text area without triggering automatic zoom or blocking scans', () => {
  const opt = new AutoCameraOptimizer();

  const blurrySig = makeSyntheticTextSignature({
    region: { x0: 10, y0: 10, x1: 40, y1: 30 },
    inkContrast: 90,
    blurry: true,
  });
  const blurryQ = assessFrameQualityFromSignature(blurrySig, 1280, 720, 1);
  const focusAct = opt.evaluateTick({
    nowMs: 1000,
    quality: blurryQ,
    currentZoom: 1.0,
    minAutoZoom: 1.0,
    maxAutoZoom: 3.0,
    isBlankFrame: false,
    isMotionUnstable: false,
    isAnalyzing: false,
    focusLockedByUser: false,
  });
  assert.equal(focusAct.type, 'focus');
  assert.equal(opt.isVerifyingAdjustment, false);
  if (focusAct.type === 'focus') {
    assert.ok(focusAct.focusPoint.x < 0.5 && focusAct.focusPoint.y < 0.5);
  }

  const smallCrispSig = makeSyntheticTextSignature({
    region: { x0: 36, y0: 28, x1: 58, y1: 44 },
    inkContrast: 175,
    blurry: false,
  });
  const smallCrispQ = assessFrameQualityFromSignature(smallCrispSig, 1280, 720, 1);
  opt.markOcrResult(68, VALID_PARSED, 2500);

  const nextAct = opt.evaluateTick({
    nowMs: 3000,
    quality: smallCrispQ,
    currentZoom: 1.0,
    minAutoZoom: 1.0,
    maxAutoZoom: 3.0,
    isBlankFrame: false,
    isMotionUnstable: false,
    isAnalyzing: false,
    focusLockedByUser: false,
  });
  assert.equal(nextAct.type, 'none');

  // New page detection must not reset user-chosen zoom automatically
  const resetRes = opt.onNewPageDetected(8000, 1.6);
  assert.equal(resetRes.resetZoomTo, null);
});

test('AutoCameraOptimizer never issues zoom actions even on incomplete documents and respects focus locks', () => {
  const opt = new AutoCameraOptimizer();
  const crispSig = makeSyntheticTextSignature({
    region: { x0: 4, y0: 4, x1: 92, y1: 68 },
    inkContrast: 170,
    blurry: false,
  });
  const crispQ = assessFrameQualityFromSignature(crispSig, 1280, 720, 1.8);
  opt.markOcrResult(62, { ...VALID_PARSED, isIncomplete: true }, 1000);

  const lockedAct = opt.evaluateTick({
    nowMs: 2500,
    quality: crispQ,
    currentZoom: 1.8,
    minAutoZoom: 1.0,
    maxAutoZoom: 3.0,
    isBlankFrame: false,
    isMotionUnstable: false,
    isAnalyzing: false,
    focusLockedByUser: true,
  });
  assert.equal(lockedAct.type, 'none');
});


import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSignatureFromGrayscale } from './sceneChangeDetector';
import {
  sortOptionsChronologically,
  parseMcqFromOcr,
} from '../../utils/mcqParser';
import {
  reconcileSourceOptions,
  verifyPracticeAnalysis,
} from '../../../server/practiceVerifier';
import { isMatchingCorrectOption } from '../../utils/companionAlerts';

test('buildSignatureFromGrayscale detects sharp document text vs blurred out-of-focus frame', () => {
  const w = 96;
  const h = 72;

  // Sharp text image: high contrast edges between dark text strokes (30) and paper background (245)
  const sharpPixels = new Uint8Array(w * h).fill(245);
  for (let y = 10; y < 60; y += 8) {
    for (let x = 12; x < 84; x += 3) {
      sharpPixels[y * w + x] = 30;
      sharpPixels[(y + 1) * w + x] = 30;
    }
  }

  // Heavily blurred image: smoothed 5x5 blur of text where high-frequency edge transitions are lost
  const blurPixels = new Uint8Array(w * h).fill(245);
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      let s = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          s += sharpPixels[(y + dy) * w + (x + dx)];
        }
      }
      blurPixels[y * w + x] = Math.round(s / 25);
    }
  }

  const sharpSig = buildSignatureFromGrayscale(sharpPixels, w, h);
  const blurSig = buildSignatureFromGrayscale(blurPixels, w, h);

  assert.equal(sharpSig.isBlank, false);
  assert.equal(sharpSig.isBlurry, false);
  assert.ok((sharpSig.sharpness ?? 0) >= 15.0, `Expected sharpness >= 15.0, got ${sharpSig.sharpness}`);

  assert.equal(blurSig.isBlank, false);
  assert.equal(blurSig.isBlurry, true);
  assert.ok((blurSig.sharpness ?? 0) < 14.0, `Expected sharpness < 14.0, got ${blurSig.sharpness}`);
});

test('Option ordering preserves labeled options in exact original positions', () => {
  const labeled = ['A. Mitochondria', 'B. Ribosome', 'C. Endoplasmic reticulum', 'D. Golgi apparatus'];
  const sorted = sortOptionsChronologically(labeled);
  assert.deepEqual(sorted, labeled);

  const numbered = ['1. 14 m/s', '2. 28 m/s', '3. 42 m/s', '4. 56 m/s'];
  const sortedNum = sortOptionsChronologically(numbered);
  assert.deepEqual(sortedNum, numbered);
});

test('Unlabeled options preserve top-to-bottom visual order and map internal identifiers sequentially', () => {
  const unlabeled = ['Oxygen', 'Carbon dioxide', 'Nitrogen', 'Argon'];
  const sorted = sortOptionsChronologically(unlabeled);
  // Must preserve exact top-to-bottom order without reversing
  assert.deepEqual(sorted, unlabeled);

  // Top option (index 0) maps to internal identifier 'A' or '1'
  assert.equal(isMatchingCorrectOption(unlabeled[0], 0, 'A', 'Oxygen'), true);
  assert.equal(isMatchingCorrectOption(unlabeled[0], 0, '1', 'Oxygen'), true);

  // Second option (index 1) maps to internal identifier 'B' or '2'
  assert.equal(isMatchingCorrectOption(unlabeled[1], 1, 'B', 'Carbon dioxide'), true);
  assert.equal(isMatchingCorrectOption(unlabeled[1], 1, '2', 'Carbon dioxide'), true);

  // Third option (index 2) maps to internal identifier 'C' or '3'
  assert.equal(isMatchingCorrectOption(unlabeled[2], 2, 'C', 'Nitrogen'), true);

  // Fourth option (index 3) maps to internal identifier 'D' or '4'
  assert.equal(isMatchingCorrectOption(unlabeled[3], 3, 'D', 'Argon'), true);

  // Never assumes the bottom option comes first
  assert.equal(isMatchingCorrectOption(unlabeled[3], 3, 'A', 'Argon'), false);
  assert.equal(isMatchingCorrectOption(unlabeled[0], 0, 'D', 'Oxygen'), false);
});

test('reconcileSourceOptions preserves top-to-bottom order and prevents reversed AI responses', () => {
  const source = ['First step', 'Second step', 'Third step', 'Fourth step'];
  // Suppose AI mistakenly reversed the choices:
  const reversedAi = ['Fourth step', 'Third step', 'Second step', 'First step'];

  const reconciled = reconcileSourceOptions(source, reversedAi);
  // Reconciled output MUST preserve source's top-to-bottom order
  assert.deepEqual(reconciled.options, source);
});

test('verifyPracticeAnalysis sets verified=true only when verification succeeds and never on uncertain/abstained results', () => {
  // 1. Successful verification on deterministic math
  const successfulResult = verifyPracticeAnalysis({
    question: 'Solve for x: 3x - 7 = 14',
    options: ['A. 5', 'B. 6', 'C. 7', 'D. 8'],
    correctOption: 'C',
    answer: '7',
    explanation: '3x - 7 = 14 => 3x = 21 => x = 7. Verified by substitution: 3(7) - 7 = 14.',
    confidence: 0.95,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
  });

  assert.equal(successfulResult.verification.verified, true);
  assert.equal(successfulResult.verification.abstained, false);
  assert.equal(successfulResult.correctOption, 'C');

  // 2. Incomplete question referencing missing diagram: verification MUST NOT be marked verified
  const incompleteResult = verifyPracticeAnalysis({
    question: 'In the figure shown above, calculate angle ABC.',
    options: ['A. 30°', 'B. 45°', 'C. 60°', 'D. 90°'],
    correctOption: 'N/A',
    answer: 'Missing figure context',
    explanation: 'Question references an unprovided diagram.',
    confidence: 0.35,
    ambiguity: 'Missing figure context',
    isIncomplete: true,
    hasImage: false,
  });

  assert.equal(incompleteResult.verification.verified, false);
  assert.equal(incompleteResult.verification.abstained, true);
  assert.equal(incompleteResult.correctOption, 'N/A');

  // 3. Calculation conflict with all options: MUST abstain honestly
  const conflictResult = verifyPracticeAnalysis({
    question: 'Evaluate 2^5 + 3^2',
    options: ['A. 25', 'B. 30', 'C. 35', 'D. 40'], // 32 + 9 = 41 (not among options!)
    correctOption: 'C',
    answer: '35',
    explanation: '2^5 + 3^2 = 32 + 9 = 41.',
    confidence: 0.8,
    ambiguity: '',
    isIncomplete: false,
    hasImage: false,
  });

  assert.equal(conflictResult.verification.verified, false);
  assert.equal(conflictResult.verification.abstained, true);
  assert.equal(conflictResult.correctOption, 'N/A');
});

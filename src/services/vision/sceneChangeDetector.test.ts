import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSignatureFromGrayscale,
  computeSceneDelta,
  SceneChangeDetector,
} from './sceneChangeDetector';

function makePattern(seed: number, size = 128): Uint8Array {
  const arr = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    arr[i] = ((i * seed + (i % 7) * 29) % 210) + 20;
  }
  return arr;
}

function makeWhitePageWithTextBlocks(startIdx: number, count: number, size = 512): Uint8Array {
  const arr = new Uint8Array(size).fill(248);
  for (let i = 0; i < count; i++) {
    arr[(startIdx + i * 3) % size] = 40;
  }
  return arr;
}

function makeJittered(base: Uint8Array, delta = 3): Uint8Array {
  const out = new Uint8Array(base.length);
  for (let i = 0; i < base.length; i++) {
    out[i] = Math.max(0, Math.min(255, base[i] + (i % 2 === 0 ? delta : -delta)));
  }
  return out;
}

test('SceneChangeDetector settles on initial question and auto-picks once', () => {
  const detector = new SceneChangeDetector({ requiredStableSamples: 2 });
  const q1 = buildSignatureFromGrayscale(makePattern(17));
  const q1Steady = buildSignatureFromGrayscale(makeJittered(q1.pixels, 2));

  const r1 = detector.evaluateFrame(q1, false);
  assert.equal(r1.action, 'wait-motion');
  assert.equal(r1.reason, 'settling-initial');

  const r2 = detector.evaluateFrame(q1Steady, false);
  assert.equal(r2.action, 'wait-motion');

  const r3 = detector.evaluateFrame(q1Steady, false);
  assert.equal(r3.action, 'auto-pick');
  assert.equal(r3.reason, 'initial-frame-ready');
  assert.equal(detector.currentState, 'locked');

  const r4 = detector.evaluateFrame(buildSignatureFromGrayscale(makeJittered(q1.pixels, 4)), false);
  assert.equal(r4.action, 'hold');
  assert.equal(r4.reason, 'same-question');
});

test('SceneChangeDetector detects two different sparse text questions on white paper', () => {
  const detector = new SceneChangeDetector({ requiredStableSamples: 2 });
  const pageQ1 = buildSignatureFromGrayscale(makeWhitePageWithTextBlocks(20, 45));
  const pageQ2 = buildSignatureFromGrayscale(makeWhitePageWithTextBlocks(180, 50));

  assert.ok(computeSceneDelta(pageQ1, pageQ2) >= 0.08);

  detector.markCaptured(pageQ1);
  const moved = detector.evaluateFrame(pageQ2, false);
  assert.equal(moved.action, 'wait-motion');
  assert.equal(moved.reason, 'scene-changing');

  detector.evaluateFrame(pageQ2, false);
  const picked = detector.evaluateFrame(pageQ2, false);
  assert.equal(picked.action, 'auto-pick');
  assert.equal(picked.reason, 'question-changed');
});

test('SceneChangeDetector waits through camera motion and auto-picks once when next question settles', () => {
  const detector = new SceneChangeDetector({ requiredStableSamples: 2 });
  const q1 = buildSignatureFromGrayscale(makePattern(17));
  const pan1 = buildSignatureFromGrayscale(makePattern(31));
  const pan2 = buildSignatureFromGrayscale(makePattern(53));
  const q2 = buildSignatureFromGrayscale(makePattern(97));
  const q2Steady = buildSignatureFromGrayscale(makeJittered(q2.pixels, 2));

  detector.markCaptured(q1);

  const m1 = detector.evaluateFrame(pan1, false);
  assert.equal(m1.action, 'wait-motion');
  assert.equal(m1.reason, 'scene-changing');

  const m2 = detector.evaluateFrame(pan2, false);
  assert.equal(m2.action, 'wait-motion');
  assert.equal(m2.reason, 'stabilizing');

  const s0 = detector.evaluateFrame(q2, false);
  assert.equal(s0.action, 'wait-motion');

  const s1 = detector.evaluateFrame(q2Steady, false);
  assert.equal(s1.action, 'wait-motion');

  const s2 = detector.evaluateFrame(q2Steady, false);
  assert.equal(s2.action, 'auto-pick');
  assert.equal(s2.reason, 'question-changed');
  assert.equal(detector.currentState, 'locked');

  const s3 = detector.evaluateFrame(q2Steady, false);
  assert.equal(s3.action, 'hold');
});

test('SceneChangeDetector ignores temporary hand wave if scene returns to same question', () => {
  const detector = new SceneChangeDetector({ requiredStableSamples: 2 });
  const q1 = buildSignatureFromGrayscale(makePattern(17));
  const hand = buildSignatureFromGrayscale(makePattern(89));
  detector.markCaptured(q1);

  const wave = detector.evaluateFrame(hand, false);
  assert.equal(wave.action, 'wait-motion');
  assert.equal(detector.currentState, 'changing');

  detector.evaluateFrame(q1, false);
  detector.evaluateFrame(q1, false);
  const settled = detector.evaluateFrame(q1, false);
  assert.equal(settled.action, 'hold');
  assert.equal(settled.reason, 'returned-to-same-scene');
  assert.equal(detector.currentState, 'locked');
});

test('SceneChangeDetector skips blank frames cleanly', () => {
  const detector = new SceneChangeDetector();
  const blank = buildSignatureFromGrayscale(new Uint8Array(128).fill(5));
  assert.equal(blank.isBlank, true);

  const res = detector.evaluateFrame(blank, false);
  assert.equal(res.action, 'skip-blank');
  assert.equal(res.reason, 'blank-frame');
});

test('SceneChangeDetector detects 2D 96x72 sparse white-page MCQ changes despite micro-jitter', () => {
  const w = 96;
  const h = 72;
  const makeSparsePage = (blocks: Array<{ x: number; y: number; len: number }>) => {
    const arr = new Uint8Array(w * h).fill(252);
    for (const b of blocks) {
      for (let dy = 0; dy < 3; dy++) {
        for (let dx = 0; dx < b.len; dx++) {
          const px = b.x + dx;
          const py = b.y + dy;
          if (px < w && py < h) {
            arr[py * w + px] = (dx + dy) % 2 === 0 ? 45 : 150;
          }
        }
      }
    }
    return arr;
  };

  const q1Pixels = makeSparsePage([
    { x: 10, y: 14, len: 36 },
    { x: 10, y: 24, len: 18 },
    { x: 10, y: 32, len: 20 },
  ]);
  const q2Pixels = makeSparsePage([
    { x: 12, y: 16, len: 52 },
    { x: 12, y: 26, len: 24 },
    { x: 12, y: 36, len: 26 },
  ]);

  const sigQ1 = buildSignatureFromGrayscale(q1Pixels, w, h);
  const sigQ1Jitter = buildSignatureFromGrayscale(makeJittered(q1Pixels, 3), w, h);
  const sigQ2 = buildSignatureFromGrayscale(q2Pixels, w, h);

  assert.ok(computeSceneDelta(sigQ1, sigQ1Jitter) < 0.03);
  assert.ok(computeSceneDelta(sigQ1, sigQ2) >= 0.07);

  const detector = new SceneChangeDetector({ requiredStableSamples: 2 });
  detector.markCaptured(sigQ1);

  assert.equal(detector.evaluateFrame(sigQ1Jitter, false).action, 'hold');
  assert.equal(detector.evaluateFrame(sigQ2, false).reason, 'scene-changing');
  detector.evaluateFrame(sigQ2, false);
  const picked = detector.evaluateFrame(sigQ2, false);
  assert.equal(picked.action, 'auto-pick');
  assert.equal(picked.reason, 'question-changed');
});

test('SceneChangeDetector triggers auto-pick on screen-only quiz change and tolerates handheld jitter', () => {
  const w = 96;
  const h = 72;
  const makeQuizScreen = (questionStartY: number, lineLen: number) => {
    const arr = new Uint8Array(w * h).fill(248);
    // Static browser top bar + bottom button wrapper across both questions
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < w; x++) arr[y * w + x] = 225;
    }
    for (let y = 62; y < 72; y++) {
      for (let x = 25; x < 70; x++) arr[y * w + x] = 180;
    }
    // Only the question block inside changes
    for (let l = 0; l < 4; l++) {
      const yBase = questionStartY + l * 8;
      for (let dy = 0; dy < 3; dy++) {
        for (let dx = 0; dx < lineLen; dx++) {
          arr[(yBase + dy) * w + (16 + dx)] = 35;
        }
      }
    }
    return arr;
  };

  const q1 = buildSignatureFromGrayscale(makeQuizScreen(18, 28), w, h);
  // Shift q1 by 1px diagonally to simulate ~12px handheld camera shake on 720p
  const q1Shifted = new Uint8Array(w * h).fill(248);
  for (let y = 1; y < h; y++) {
    for (let x = 1; x < w; x++) {
      q1Shifted[y * w + x] = q1.pixels[(y - 1) * w + (x - 1)];
    }
  }
  const q1Shake = buildSignatureFromGrayscale(q1Shifted, w, h);

  const q2A = buildSignatureFromGrayscale(makeQuizScreen(24, 52), w, h);
  const q2B = buildSignatureFromGrayscale(makeJittered(q2A.pixels, 6), w, h);

  assert.ok(computeSceneDelta(q1, q1Shake) < 0.04);
  assert.ok(computeSceneDelta(q1, q2A) >= 0.06);
  assert.ok(computeSceneDelta(q2A, q2B) < 0.075);

  const detector = new SceneChangeDetector({ requiredStableSamples: 2 });
  detector.markCaptured(q1);

  assert.equal(detector.evaluateFrame(q1Shake, false).action, 'hold');
  assert.equal(detector.evaluateFrame(q2A, false).reason, 'scene-changing');
  detector.evaluateFrame(q2B, false);
  const picked = detector.evaluateFrame(q2A, false);
  assert.equal(picked.action, 'auto-pick');
  assert.equal(picked.reason, 'question-changed');
});

test('shouldAutoTriggerScan fires strictly once per question and blocks wait-motion, hold, and same OCR fingerprint', async () => {
  const { shouldAutoTriggerScan } = await import('./sceneChangeDetector');

  assert.equal(shouldAutoTriggerScan({ evalAction: 'wait-motion' }), false);
  assert.equal(shouldAutoTriggerScan({ evalAction: 'hold' }), false);
  assert.equal(shouldAutoTriggerScan({ evalAction: 'skip-blank' }), false);

  // Fires once when scene transitions cleanly to auto-pick
  assert.equal(
    shouldAutoTriggerScan({
      evalAction: 'auto-pick',
      currentOcrFingerprint: 'q1-fp',
      lastAttemptedOcrFingerprint: '',
    }),
    true
  );

  // Stays locked when OCR fingerprint matches previous attempt on same question
  assert.equal(
    shouldAutoTriggerScan({
      evalAction: 'auto-pick',
      currentOcrFingerprint: 'q1-fp',
      lastAttemptedOcrFingerprint: 'q1-fp',
    }),
    false
  );

  // Unlocks automatically when user moves to next question
  assert.equal(
    shouldAutoTriggerScan({
      evalAction: 'auto-pick',
      currentOcrFingerprint: 'q2-fp',
      lastAttemptedOcrFingerprint: 'q1-fp',
    }),
    true
  );
});

test('SceneChangeDetector detects compact single-line stationary question swap without camera shake', () => {
  const w = 96;
  const h = 72;
  const buildStaticScreenWithLine = (lineOffsetX: number, lineLen: number) => {
    const arr = new Uint8Array(w * h).fill(250);
    // Static chrome top/bottom occupying most of viewport
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < w; x++) arr[y * w + x] = 220;
    }
    // Single thin text line replacing previous question in exact same area
    for (let dy = 0; dy < 3; dy++) {
      for (let dx = 0; dx < lineLen; dx++) {
        arr[(24 + dy) * w + (lineOffsetX + dx)] = (dx % 2 === 0 ? 30 : 120);
      }
    }
    return arr;
  };

  const q1 = buildSignatureFromGrayscale(buildStaticScreenWithLine(16, 22), w, h);
  const q2 = buildSignatureFromGrayscale(buildStaticScreenWithLine(34, 42), w, h);

  assert.ok(computeSceneDelta(q1, q2) >= 0.045, 'Localized text peak should register subtle screen swaps');

  const detector = new SceneChangeDetector({
    changeThreshold: 0.045,
    requiredStableSamples: 2,
  });
  detector.markCaptured(q1);
  assert.equal(detector.evaluateFrame(q2, false).reason, 'scene-changing');
  detector.evaluateFrame(q2, false);
  const picked = detector.evaluateFrame(q2, false);
  assert.equal(picked.action, 'auto-pick');
});

test('shouldProbeStationaryChange gates periodic local OCR checks cleanly on locked frames', async () => {
  const { shouldProbeStationaryChange } = await import('./sceneChangeDetector');

  assert.equal(
    shouldProbeStationaryChange({
      detectorState: 'locked',
      isAnalyzing: false,
      isCaptureBusy: false,
      isBlank: false,
      isBlurry: false,
      sceneDelta: 0.02,
      nowMs: 10_000,
      lastProbeAtMs: 9_000,
      lastSolvedAtMs: 5_000,
    }),
    true
  );

  // Untouched static frame waits longer sanity interval (4000ms) instead of hammering every 1.5s
  assert.equal(
    shouldProbeStationaryChange({
      detectorState: 'locked',
      isAnalyzing: false,
      isCaptureBusy: false,
      isBlank: false,
      isBlurry: false,
      sceneDelta: 0.005,
      stationaryDelta: 0.01,
      nowMs: 10_000,
      lastProbeAtMs: 8_200,
      lastSolvedAtMs: 5_000,
    }),
    false
  );
  assert.equal(
    shouldProbeStationaryChange({
      detectorState: 'locked',
      isAnalyzing: false,
      isCaptureBusy: false,
      isBlank: false,
      isBlurry: false,
      sceneDelta: 0.005,
      stationaryDelta: 0.09,
      nowMs: 10_000,
      lastProbeAtMs: 9_100,
      lastSolvedAtMs: 5_000,
    }),
    true
  );

  // Respects analyzing/blurry/recent-solve guards
  assert.equal(
    shouldProbeStationaryChange({
      detectorState: 'locked',
      isAnalyzing: true,
      isBlank: false,
      isBlurry: false,
      sceneDelta: 0.03,
      nowMs: 10_000,
      lastProbeAtMs: 5_000,
      lastSolvedAtMs: 5_000,
    }),
    false
  );
  assert.equal(
    shouldProbeStationaryChange({
      detectorState: 'locked',
      isAnalyzing: false,
      isBlank: false,
      isBlurry: false,
      sceneDelta: 0.03,
      nowMs: 10_000,
      lastProbeAtMs: 5_000,
      lastSolvedAtMs: 9_400,
    }),
    false
  );
});

test('SceneChangeDetector catches subtle stationary screen question swap when shift-tolerant sceneDelta is low without hand waving', async () => {
  const { computeStationaryTextDelta } = await import('./sceneChangeDetector');
  const w = 96;
  const h = 72;

  const makeExamCard = (variant: 'q1' | 'q2') => {
    const arr = new Uint8Array(w * h).fill(248);
    // Heavy static surrounding exam interface + watermark grid (same in both Q1 and Q2)
    for (let y = 0; y < 14; y++) {
      for (let x = 0; x < w; x++) arr[y * w + x] = 210;
    }
    for (let y = 58; y < h; y++) {
      for (let x = 0; x < w; x++) arr[y * w + x] = 220;
    }
    for (let y = 16; y < 56; y += 8) {
      for (let x = 12; x < 84; x += 12) arr[y * w + x] = 205;
    }
    // Very small localized question line changing cleanly in-place
    if (variant === 'q1') {
      for (let dx = 20; dx < 46; dx++) {
        arr[28 * w + dx] = dx % 2 === 0 ? 35 : 110;
        arr[29 * w + dx] = 45;
      }
    } else {
      for (let dx = 36; dx < 72; dx++) {
        arr[31 * w + dx] = dx % 2 === 0 ? 35 : 110;
        arr[32 * w + dx] = 45;
      }
    }
    return buildSignatureFromGrayscale(arr, w, h);
  };

  const q1 = makeExamCard('q1');
  const q1Noise = buildSignatureFromGrayscale(makeJittered(q1.pixels, 3), w, h);
  const q2 = makeExamCard('q2');

  // Same frame with luminance jitter stays near 0
  assert.ok(computeStationaryTextDelta(q1, q1Noise) < 0.05);
  // Subtle in-place swap may have low shift-tolerant delta, but strong stationary text delta
  assert.ok(computeStationaryTextDelta(q1, q2) >= 0.2);

  const detector = new SceneChangeDetector({
    changeThreshold: 0.055,
    requiredStableSamples: 2,
  });
  detector.markCaptured(q1);

  // Sitting on Q1 stays locked cleanly
  assert.equal(detector.evaluateFrame(q1Noise, false).action, 'hold');
  assert.equal(detector.evaluateFrame(q1, false).action, 'hold');

  // Swap directly to Q2 without any hand wave -> triggers auto-pick automatically in 3 steady ticks
  detector.evaluateFrame(q2, false);
  detector.evaluateFrame(q2, false);
  const picked = detector.evaluateFrame(q2, false);
  assert.equal(picked.action, 'auto-pick');
  assert.equal(picked.reason, 'question-changed');
});



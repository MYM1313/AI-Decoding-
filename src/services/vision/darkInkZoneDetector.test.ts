import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDarkInkZonesFromGrayscale,
  computeDarkInkZoneDelta,
} from './darkInkZoneDetector';
import { buildSignatureFromGrayscale, SceneChangeDetector } from './sceneChangeDetector';

function renderMockCUCETScreen(opts: {
  activePill: number;
  questionHeaderWidth: number;
  stemWidth: number;
  optionWidths: number[];
  shiftX?: number;
  shiftY?: number;
  noiseAmp?: number;
}): Uint8Array {
  const w = 384;
  const h = 288;
  const sx = opts.shiftX ?? 0;
  const sy = opts.shiftY ?? 0;
  const amp = opts.noiseAmp ?? 0;
  const px = new Uint8Array(w * h).fill(248);

  const drawRect = (x: number, y: number, rw: number, rh: number, color: number) => {
    for (let yy = Math.max(0, y); yy < Math.min(h, y + rh); yy++) {
      for (let xx = Math.max(0, x); xx < Math.min(w, x + rw); xx++) {
        px[yy * w + xx] = color;
      }
    }
  };

  // Static dark red top navigation bar
  drawRect(0, 0, w, 28, 72);

  // Repeating light-gray diagonal watermark grid (e.g. "sandhu 4521624632" stamps, lum ~175)
  for (let wy = 34; wy < h - 18; wy += 32) {
    for (let wx = 12; wx < w - 36; wx += 54) {
      const ox = wx + ((wy / 32) % 2) * 20;
      drawRect(ox, wy, 28, 3, 178);
      drawRect(ox - 2, wy + 5, 34, 3, 182);
    }
  }

  // Top question number strip [1] [2] [3] [4] ...
  for (let i = 1; i <= 8; i++) {
    const pillX = 78 + i * 24 + sx;
    const pillY = 38 + sy;
    if (i === opts.activePill) {
      // Active pill highlight border (dark ink)
      drawRect(pillX, pillY, 18, 2, 35);
      drawRect(pillX, pillY + 14, 18, 2, 35);
      drawRect(pillX, pillY, 2, 16, 35);
      drawRect(pillX + 16, pillY, 2, 16, 35);
    } else {
      // Subtle inactive pill border (light gray)
      drawRect(pillX, pillY, 18, 16, 232);
    }
    drawRect(pillX + 6, pillY + 6, 5, 4, 40);
  }

  // Left pane: "Question N" heading
  drawRect(22 + sx, 74 + sy, opts.questionHeaderWidth, 5, 25);

  // Thin crisp question stem line in middle left zone (dark black ink)
  drawRect(22 + sx, 108 + sy, opts.stemWidth, 4, 28);

  // Right pane: static "Select an option" + 4 option card borders + tiny option ink inside cards
  drawRect(204 + sx, 74 + sy, 52, 5, 32);
  for (let i = 0; i < 4; i++) {
    const oy = 98 + i * 32 + sy;
    // Light gray card outline (filtered out by dark-ink threshold)
    drawRect(204 + sx, oy, 148, 24, 238);
    // Dark text strokes inside each option
    const ow = opts.optionWidths[i] ?? 18;
    drawRect(216 + sx, oy + 10, ow, 4, 28);
  }

  if (amp > 0) {
    for (let i = 0; i < px.length; i++) {
      const n = i % 2 === 0 ? amp : -amp;
      px[i] = Math.max(0, Math.min(255, px[i] + n));
    }
  }

  return px;
}

test('buildDarkInkZonesFromGrayscale suppresses light-gray watermarks and detects Question 2 -> Question 3 on stationary 384x288 screens', () => {
  const q2Pixels = renderMockCUCETScreen({
    activePill: 2,
    questionHeaderWidth: 44,
    stemWidth: 112,
    optionWidths: [8, 10, 14, 58], // a, an, the, No article needed
  });
  const q2JitterPixels = renderMockCUCETScreen({
    activePill: 2,
    questionHeaderWidth: 44,
    stemWidth: 112,
    optionWidths: [8, 10, 14, 58],
    shiftX: 4,
    shiftY: 2,
    noiseAmp: 4,
  });
  const q3Pixels = renderMockCUCETScreen({
    activePill: 3,
    questionHeaderWidth: 48,
    stemWidth: 74,
    optionWidths: [42, 36, 28, 44],
  });

  const zQ2 = buildDarkInkZonesFromGrayscale(q2Pixels, 384, 288);
  const zQ2Jitter = buildDarkInkZonesFromGrayscale(q2JitterPixels, 384, 288);
  const zQ3 = buildDarkInkZonesFromGrayscale(q3Pixels, 384, 288);

  assert.ok(zQ2 && zQ2Jitter && zQ3);
  assert.equal(zQ2.polarity, 'light-bg');

  // Same question with +/-4px camera tremor and +/-4 noise stays cleanly low
  const sameJitterDelta = computeDarkInkZoneDelta(zQ2, zQ2Jitter);
  assert.ok(
    sameJitterDelta.zoneDelta < 0.08,
    `Expected mild hand tremor on same Q2 to stay < 0.08, got ${sameJitterDelta.zoneDelta}`
  );

  // Switching to Q3 on stationary stamped screen triggers strongly across middle + header + row-width bands
  const q2ToQ3Delta = computeDarkInkZoneDelta(zQ2, zQ3);
  assert.ok(
    q2ToQ3Delta.zoneDelta >= 0.16,
    `Expected stationary Q2->Q3 swap to produce zoneDelta >= 0.16, got ${q2ToQ3Delta.zoneDelta}`
  );
  assert.ok(q2ToQ3Delta.rowWidthDelta >= 0.15);
  assert.ok(q2ToQ3Delta.headerDelta >= 0.12);
});

test('SceneChangeDetector auto-picks stationary Q2 -> Q3 via 4x Dark-Ink zones in Cropped Vision mode without hand waving', () => {
  const w = 96;
  const h = 72;

  const downsample96 = (hi: Uint8Array): Uint8Array => {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        out[y * w + x] = hi[(y * 4 + 1) * 384 + (x * 4 + 1)];
      }
    }
    return out;
  };

  const makeFullSig = (opts: Parameters<typeof renderMockCUCETScreen>[0]) => {
    const hi = renderMockCUCETScreen(opts);
    const base = buildSignatureFromGrayscale(downsample96(hi), w, h);
    const darkInkZones = buildDarkInkZonesFromGrayscale(hi, 384, 288);
    return { ...base, darkInkZones };
  };

  const q2 = makeFullSig({
    activePill: 2,
    questionHeaderWidth: 44,
    stemWidth: 112,
    optionWidths: [8, 10, 14, 58],
  });
  const q2Noise = makeFullSig({
    activePill: 2,
    questionHeaderWidth: 44,
    stemWidth: 112,
    optionWidths: [8, 10, 14, 58],
    noiseAmp: 3,
  });
  const q3 = makeFullSig({
    activePill: 3,
    questionHeaderWidth: 48,
    stemWidth: 68,
    optionWidths: [40, 34, 28, 46],
  });

  const detector = new SceneChangeDetector({ requiredStableSamples: 2 });
  detector.markCaptured(q2);

  // Stationary Q2 stays locked cleanly
  assert.equal(detector.evaluateFrame(q2Noise, false).action, 'hold');
  assert.equal(detector.evaluateFrame(q2, false).action, 'hold');

  // Switch cleanly to Q3 with ZERO hand waving -> automatically picks up within 2-3 steady ticks
  let autoPicked = false;
  for (let i = 0; i < 4; i++) {
    const res = detector.evaluateFrame(q3, false);
    if (res.action === 'auto-pick' && res.reason === 'question-changed') {
      autoPicked = true;
      break;
    }
  }
  assert.equal(autoPicked, true);
});

test('buildDarkInkZonesFromGrayscale handles dark-mode screens and invalid inputs safely', () => {
  assert.equal(buildDarkInkZonesFromGrayscale(new Uint8Array(100), 10, 10), null);

  const w = 128;
  const h = 96;
  const darkBgQ1 = new Uint8Array(w * h).fill(24);
  for (let dx = 20; dx < 80; dx++) {
    darkBgQ1[40 * w + dx] = 235;
    darkBgQ1[41 * w + dx] = 235;
  }
  const darkBgQ2 = new Uint8Array(w * h).fill(24);
  for (let dx = 20; dx < 45; dx++) {
    darkBgQ2[52 * w + dx] = 235;
    darkBgQ2[53 * w + dx] = 235;
  }

  const z1 = buildDarkInkZonesFromGrayscale(darkBgQ1, w, h);
  const z2 = buildDarkInkZonesFromGrayscale(darkBgQ2, w, h);
  assert.ok(z1 && z2);
  assert.equal(z1.polarity, 'dark-bg');
  assert.ok(computeDarkInkZoneDelta(z1, z2).zoneDelta >= 0.25);
});

test('header watch detects Question # / pill swap even when stem and option widths are identical', () => {
  const q4 = buildDarkInkZonesFromGrayscale(
    renderMockCUCETScreen({
      activePill: 4,
      questionHeaderWidth: 46,
      stemWidth: 96,
      optionWidths: [18, 22, 16, 20],
    }),
    384,
    288
  );
  const q5 = buildDarkInkZonesFromGrayscale(
    renderMockCUCETScreen({
      activePill: 5,
      questionHeaderWidth: 50,
      stemWidth: 96,
      optionWidths: [18, 22, 16, 20],
    }),
    384,
    288
  );
  const delta = computeDarkInkZoneDelta(q4, q5);
  assert.ok(
    delta.headerDelta >= 0.14 && delta.zoneDelta >= 0.12,
    `Expected pill [4]->[5] header swap to trigger cleanly, got headerDelta=${delta.headerDelta}, zoneDelta=${delta.zoneDelta}`
  );
});

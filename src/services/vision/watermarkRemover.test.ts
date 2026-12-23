import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTightTextContentRect,
  detectExamPortalContentBounds,
  detectWatermarkPeriod,
  removeRepeatingWatermarkRgba,
} from './watermarkRemover';

function makeWhiteRgba(width: number, height: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  buf.fill(255);
  return buf;
}

function fillRect(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number
): void {
  const sx = Math.max(0, Math.floor(x0));
  const sy = Math.max(0, Math.floor(y0));
  const ex = Math.min(width, Math.ceil(x1));
  const ey = Math.min(height, Math.ceil(y1));
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
}

test('detectExamPortalContentBounds strips red banner and footer while keeping clean pages intact', () => {
  const w = 800;
  const h = 450;

  // Clean page: untouched
  const clean = makeWhiteRgba(w, h);
  fillRect(clean, w, h, 80, 120, 420, 145, 25, 25, 25);
  const cleanBounds = detectExamPortalContentBounds(clean, w, h);
  assert.equal(cleanBounds.removedHeader, false);
  assert.equal(cleanBounds.removedFooter, false);
  assert.equal(cleanBounds.sy, 0);
  assert.equal(cleanBounds.sh, h);

  // Portal page with red top banner (with white name text inside), toolbar rule, and footer
  const portal = makeWhiteRgba(w, h);
  fillRect(portal, w, h, 0, 0, w, 46, 200, 45, 45);
  fillRect(portal, w, h, 300, 18, 460, 28, 255, 255, 255); // simulated name/code text inside banner
  fillRect(portal, w, h, 0, 82, w, 84, 210, 214, 220); // toolbar bottom divider
  fillRect(portal, w, h, 60, 130, 480, 152, 20, 20, 20); // question stem
  fillRect(portal, w, h, 0, 412, w, 450, 232, 234, 238); // footer strip

  const bounds = detectExamPortalContentBounds(portal, w, h);
  assert.equal(bounds.removedHeader, true);
  assert.equal(bounds.removedFooter, true);
  assert.ok(bounds.sy >= 46, `expected sy >= 46, got ${bounds.sy}`);
  assert.ok(bounds.sy + bounds.sh <= 415, `expected bottom <= 415, got ${bounds.sy + bounds.sh}`);
});

test('removeRepeatingWatermarkRgba passes clean pages through untouched', () => {
  const w = 640;
  const h = 360;
  const clean = makeWhiteRgba(w, h);
  fillRect(clean, w, h, 80, 100, 320, 118, 20, 20, 20);
  fillRect(clean, w, h, 380, 100, 520, 118, 20, 20, 20);

  const res = removeRepeatingWatermarkRgba(clean, w, h);
  assert.equal(res.method, 'passthrough');
  assert.ok(res.afterRatio <= 0.1);
});

test('removeRepeatingWatermarkRgba erases asymmetric dark-left / light-right periodic stamps while keeping black text', () => {
  const w = 720;
  const h = 420;
  const rgba = makeWhiteRgba(w, h);

  // Red exam banner header + footer strip
  fillRect(rgba, w, h, 0, 0, w, 38, 195, 42, 42);
  fillRect(rgba, w, h, 0, 392, w, h, 230, 232, 236);

  // Repeating tiled watermark stamp (period dx=90, dy=60)
  // Left half is DARK (lum ~70), right half is LIGHT (lum ~170) — matching real exam portal asymmetry
  for (let ty = 44; ty < 388; ty += 60) {
    for (let tx = 8; tx < w - 20; tx += 90) {
      const shade = tx < w * 0.5 ? 72 : 172;
      fillRect(rgba, w, h, tx, ty + 10, tx + 46, ty + 17, shade, shade, shade);
      fillRect(rgba, w, h, tx + 8, ty + 24, tx + 52, ty + 31, shade, shade, shade);
    }
  }

  // Real crisp black question stem & option crossing right across watermark tiles
  fillRect(rgba, w, h, 60, 132, 340, 148, 12, 12, 12);
  fillRect(rgba, w, h, 420, 132, 540, 148, 12, 12, 12);
  fillRect(rgba, w, h, 420, 192, 510, 208, 12, 12, 12);

  // Verify period detection picks fundamental dx=90, dy=60 (not 2x harmonic)
  const gray = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    gray[i] = Math.round(
      0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]
    );
  }
  const period = detectWatermarkPeriod(gray, w, h, 255);
  assert.equal(period.detected, true);
  assert.ok(Math.abs(period.dx - 90) <= 3, `expected dx~90, got ${period.dx}`);
  assert.ok(Math.abs(period.dy - 60) <= 3, `expected dy~60, got ${period.dy}`);

  const res = removeRepeatingWatermarkRgba(rgba, w, h);
  assert.equal(res.removedHeader, true);
  assert.equal(res.removedFooter, true);
  assert.equal(res.method, 'periodic-template');
  assert.ok(res.beforeRatio >= 0.5, `expected beforeRatio >= 0.5, got ${res.beforeRatio}`);
  assert.ok(res.afterRatio <= 0.15, `expected afterRatio <= 0.15, got ${res.afterRatio}`);

  // Confirm lower-left dark watermark area was whitened
  const sampleY = Math.min(res.height - 15, res.height - 50);
  let darkResidualLeft = 0;
  for (let x = 20; x < Math.floor(res.width * 0.45); x += 2) {
    const idx = (sampleY * res.width + x) * 4;
    if (res.rgba[idx] < 200) darkResidualLeft++;
  }
  assert.equal(darkResidualLeft, 0, `expected 0 leftover watermark pixels on left side, got ${darkResidualLeft}`);

  // Confirm real black text stem pixels survived intact
  let survivingTextPixels = 0;
  const textY = Math.max(0, 140 - res.contentRect.sy);
  for (let x = 70; x < 320; x++) {
    const idx = (textY * res.width + x) * 4;
    if (res.rgba[idx] < 80) survivingTextPixels++;
  }
  assert.ok(survivingTextPixels >= 180, `expected >= 180 surviving text pixels, got ${survivingTextPixels}`);

  // Confirm tight text cropping trims empty lower whitespace
  const tight = computeTightTextContentRect(res.rgba, res.width, res.height);
  assert.ok(tight.sh <= res.height);
  assert.ok(tight.sh < res.height * 0.65, `expected tight height < 65% of content height, got ${tight.sh}/${res.height}`);
  assert.ok(tight.sw > 300);
});

test('removeRepeatingWatermarkRgba falls back cleanly on non-periodic tilted shadows', () => {
  const w = 640;
  const h = 360;
  const rgba = makeWhiteRgba(w, h);

  // Add uneven shadow gradient from left (lum 205) to right (lum 250)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const bg = Math.round(205 + (x / w) * 45);
      const idx = (y * w + x) * 4;
      rgba[idx] = bg;
      rgba[idx + 1] = bg;
      rgba[idx + 2] = bg;
    }
  }

  // Jittered/tilted mid-gray watermark stamps breaking strict periodicity
  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let ty = 20; ty < h - 25; ty += 48) {
    for (let tx = 15; tx < w - 55; tx += 74) {
      const jx = Math.round((rand() - 0.5) * 26);
      const jy = Math.round((rand() - 0.5) * 22);
      const shade = Math.round(168 + (tx / w) * 22);
      fillRect(rgba, w, h, tx + jx, ty + jy, tx + jx + 42, ty + jy + 10, shade, shade, shade);
      fillRect(rgba, w, h, tx + jx + 4, ty + jy + 16, tx + jx + 44, ty + jy + 24, shade, shade, shade);
    }
  }

  // Real black text question stem
  fillRect(rgba, w, h, 80, 120, 420, 140, 20, 20, 20);

  const res = removeRepeatingWatermarkRgba(rgba, w, h);
  assert.ok(res.afterRatio <= 0.25, `expected adaptive fallback residue <= 0.25, got ${res.afterRatio}`);
  let survivingInk = 0;
  for (let x = 90; x < 410; x++) {
    const idx = (130 * res.width + x) * 4;
    if (res.rgba[idx] < 100) survivingInk++;
  }
  assert.ok(survivingInk >= 250, `expected dark text preserved under adaptive fallback, got ${survivingInk}`);
});

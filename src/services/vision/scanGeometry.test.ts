import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampScanRegion,
  classifyFrameVisibility,
  computeSmartQuestionCropRect,
  mapScanRegionToSourceRect,
  preprocessRgbaForOcr,
} from './scanGeometry';

test('clampScanRegion enforces bounds and minimum usable size', () => {
  const clamped = clampScanRegion({ x: 0.9, y: -0.2, width: 0.1, height: 0.05 });
  assert.ok(clamped.width >= 0.28);
  assert.ok(clamped.height >= 0.22);
  assert.ok(clamped.x + clamped.width <= 1);
  assert.ok(clamped.y >= 0 && clamped.y + clamped.height <= 1);
});

test('mapScanRegionToSourceRect maps object-contain and object-cover accurately', () => {
  const containRect = mapScanRegionToSourceRect({
    sourceWidth: 1280,
    sourceHeight: 720,
    objectFit: 'contain',
    region: { x: 0.1, y: 0.2, width: 0.5, height: 0.5 },
  });
  assert.deepEqual(containRect, { sx: 128, sy: 144, sw: 640, sh: 360 });

  // Landscape 1280x720 rendered inside portrait 360x640 viewport with object-cover
  const coverRect = mapScanRegionToSourceRect({
    sourceWidth: 1280,
    sourceHeight: 720,
    viewportWidth: 360,
    viewportHeight: 640,
    objectFit: 'cover',
    region: { x: 0, y: 0, width: 1, height: 1 },
  });
  assert.equal(coverRect.sh, 720);
  assert.equal(coverRect.sw, 405);
  assert.ok(coverRect.sx > 400);

  // 2.0x digital zoom crops center 50% width & height of the object-cover viewport
  const zoomedRect = mapScanRegionToSourceRect({
    sourceWidth: 1280,
    sourceHeight: 720,
    viewportWidth: 360,
    viewportHeight: 640,
    objectFit: 'cover',
    region: { x: 0, y: 0, width: 1, height: 1 },
    digitalZoom: 2.0,
  });
  assert.equal(zoomedRect.sh, 360);
  assert.equal(zoomedRect.sw, 203);
  assert.ok(zoomedRect.sx > coverRect.sx && zoomedRect.sy === 180);
});

test('preprocessRgbaForOcr detects blank frames cleanly', () => {
  const width = 40;
  const height = 40;
  const blank = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < blank.length; i += 4) {
    blank[i] = 240;
    blank[i + 1] = 240;
    blank[i + 2] = 240;
    blank[i + 3] = 255;
  }
  const metrics = preprocessRgbaForOcr(blank, width, height);
  assert.equal(metrics.isBlankFrame, true);
});

test('preprocessRgbaForOcr normalizes uneven lighting while keeping dark text strokes readable', () => {
  const width = 80;
  const height = 48;
  const rgba = new Uint8ClampedArray(width * height * 4);

  // Left half in deep shadow (paper=90, ink=40); right half bright (paper=235, ink=140)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const inShadow = x < width / 2;
      const isInk = y >= 16 && y <= 28 && x % 10 >= 3 && x % 10 <= 6;
      const val = inShadow ? (isInk ? 36 : 92) : isInk ? 120 : 236;
      rgba[idx] = val;
      rgba[idx + 1] = val;
      rgba[idx + 2] = val;
      rgba[idx + 3] = 255;
    }
  }

  const metrics = preprocessRgbaForOcr(rgba, width, height);
  assert.equal(metrics.isBlankFrame, false);
  assert.equal(metrics.isUnevenLighting, true);

  // Verify shadow ink pixel is noticeably darker than shadow paper pixel after enhancement
  const shadowInk = rgba[(22 * width + 14) * 4];
  const shadowPaper = rgba[(22 * width + 18) * 4];
  assert.ok(shadowPaper - shadowInk > 55);
});

test('classifyFrameVisibility separates fog/severe blur, dark, glare, blank, slight-blur, and clear frames', () => {
  assert.equal(
    classifyFrameVisibility({ meanLuminance: 4, contrastStdDev: 1, sharpnessScore: 0 }),
    'dark'
  );
  assert.equal(
    classifyFrameVisibility({ meanLuminance: 253, contrastStdDev: 4, sharpnessScore: 1 }),
    'glare'
  );
  assert.equal(
    classifyFrameVisibility({ meanLuminance: 180, contrastStdDev: 2.5, sharpnessScore: 0.8 }),
    'blank'
  );
  assert.equal(
    classifyFrameVisibility({ meanLuminance: 145, contrastStdDev: 9, sharpnessScore: 1.1 }),
    'fog-or-severe-blur'
  );
  assert.equal(
    classifyFrameVisibility({ meanLuminance: 180, contrastStdDev: 24, sharpnessScore: 4.5 }),
    'slight-blur'
  );
  assert.equal(
    classifyFrameVisibility({ meanLuminance: 195, contrastStdDev: 38, sharpnessScore: 14 }),
    'clear'
  );
});

test('computeSmartQuestionCropRect isolates cluttered question cluster with safe padding and skips near-full frames', () => {
  const smart = computeSmartQuestionCropRect({
    focusBox: { x: 0.1, y: 0.25, width: 0.5, height: 0.35 },
    sourceWidth: 1600,
    sourceHeight: 900,
  });
  assert.ok(smart);
  assert.ok(smart!.sx < Math.round(0.1 * 1600));
  assert.ok(smart!.sy < Math.round(0.25 * 900));
  assert.ok(smart!.sw > Math.round(0.5 * 1600) && smart!.sw < 1350);
  assert.ok(smart!.sh > Math.round(0.35 * 900) && smart!.sh < 700);

  const fullCoverage = computeSmartQuestionCropRect({
    focusBox: { x: 0.02, y: 0.02, width: 0.95, height: 0.95 },
    sourceWidth: 1600,
    sourceHeight: 900,
  });
  assert.equal(fullCoverage, null);

  const sliver = computeSmartQuestionCropRect({
    focusBox: { x: 0.4, y: 0.4, width: 0.04, height: 0.03 },
    sourceWidth: 1600,
    sourceHeight: 900,
  });
  assert.equal(sliver, null);
});

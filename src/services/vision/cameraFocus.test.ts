import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSafeExposureCompensation,
  detectCameraFocusCapabilities,
  lockCameraFocus,
  mapViewportPointToCameraPoint,
  triggerPointAutofocus,
  unlockCameraFocus,
} from './cameraFocus';

test('mapViewportPointToCameraPoint maps object-cover taps accurately to sensor coordinates', () => {
  // 16:9 camera (1920x1080) inside a portrait 9:16 mobile viewport (360x640)
  // Sensor is much wider than viewport -> left/right edges are cropped by object-cover
  const center = mapViewportPointToCameraPoint({
    x: 180,
    y: 320,
    viewportWidth: 360,
    viewportHeight: 640,
    videoWidth: 1920,
    videoHeight: 1080,
    objectFit: 'cover',
  });
  assert.equal(center.x, 0.5);
  assert.equal(center.y, 0.5);

  const leftEdge = mapViewportPointToCameraPoint({
    x: 0,
    y: 0,
    viewportWidth: 360,
    viewportHeight: 640,
    videoWidth: 1920,
    videoHeight: 1080,
    objectFit: 'cover',
  });
  // Visible width fraction = (360/640) / (1920/1080) = 0.5625 / 1.7778 = 0.3164 -> left offset ~0.3418
  assert.ok(leftEdge.x > 0.33 && leftEdge.x < 0.35, `Expected cropped sensor X ~0.3418, got ${leftEdge.x}`);
  assert.equal(leftEdge.y, 0);

  const rightEdge = mapViewportPointToCameraPoint({
    x: 360,
    y: 640,
    viewportWidth: 360,
    viewportHeight: 640,
    videoWidth: 1920,
    videoHeight: 1080,
    objectFit: 'cover',
  });
  assert.ok(rightEdge.x > 0.65 && rightEdge.x < 0.67, `Expected cropped sensor X ~0.6582, got ${rightEdge.x}`);
  assert.equal(rightEdge.y, 1);

  const zoomedTopEdge = mapViewportPointToCameraPoint({
    x: 180,
    y: 0,
    viewportWidth: 360,
    viewportHeight: 640,
    videoWidth: 1920,
    videoHeight: 1080,
    objectFit: 'cover',
    digitalZoom: 2.0,
  });
  assert.equal(zoomedTopEdge.x, 0.5);
  assert.equal(zoomedTopEdge.y, 0.25);
});

test('detectCameraFocusCapabilities does not claim focus lock when only continuous focus is supported', () => {
  const continuousOnlyTrack = {
    getCapabilities: () =>
      ({
        focusMode: ['continuous'],
        pointsOfInterest: true,
        exposureMode: ['continuous'],
      }) as unknown as MediaTrackCapabilities,
  };

  const caps = detectCameraFocusCapabilities(continuousOnlyTrack);
  assert.equal(caps.supportsPointFocus, true);
  assert.equal(caps.supportsContinuousFocus, true);
  assert.equal(caps.supportsFocusLock, false);

  const emptyTrack = {
    getCapabilities: () => ({}) as MediaTrackCapabilities,
  };
  const emptyCaps = detectCameraFocusCapabilities(emptyTrack);
  assert.equal(emptyCaps.supportsPointFocus, false);
  assert.equal(emptyCaps.supportsFocusLock, false);
  assert.equal(emptyCaps.supportsExposureAdjustment, false);
});

test('lockCameraFocus verifies hardware focusMode and refuses to pretend focus is locked if unsupported or reverted', async () => {
  const unsupportedTrack = {
    getCapabilities: () => ({ focusMode: ['continuous'] }) as unknown as MediaTrackCapabilities,
    getSettings: () => ({ focusMode: 'continuous' }) as unknown as MediaTrackSettings,
    applyConstraints: async () => undefined,
  } as unknown as MediaStreamTrack;

  const unsupportedCaps = detectCameraFocusCapabilities(unsupportedTrack);
  const res1 = await lockCameraFocus({ track: unsupportedTrack, capabilities: unsupportedCaps });
  assert.equal(res1.locked, false);
  assert.equal(res1.modeUsed, 'unsupported');

  // Simulate device advertising 'manual' in capabilities, but getSettings stays 'continuous'
  const deceptiveTrack = {
    getCapabilities: () => ({ focusMode: ['continuous', 'manual'] }) as unknown as MediaTrackCapabilities,
    getSettings: () => ({ focusMode: 'continuous' }) as unknown as MediaTrackSettings,
    applyConstraints: async () => undefined,
  } as unknown as MediaStreamTrack;
  const deceptiveCaps = detectCameraFocusCapabilities(deceptiveTrack);
  const res2 = await lockCameraFocus({ track: deceptiveTrack, capabilities: deceptiveCaps });
  assert.equal(res2.locked, false);

  // Simulate genuine manual focus lock preserving focusDistance
  let appliedConstraintsList: unknown[] = [];
  let currentMode = 'continuous';
  const genuineTrack = {
    getCapabilities: () =>
      ({
        focusMode: ['continuous', 'single-shot', 'manual'],
        focusDistance: { min: 0.05, max: 1, step: 0.01 },
        pointsOfInterest: true,
        exposureMode: ['continuous', 'single-shot'],
        exposureCompensation: { min: -2, max: 2, step: 0.25 },
      }) as unknown as MediaTrackCapabilities,
    getSettings: () =>
      ({
        focusMode: currentMode,
        focusDistance: 0.32,
      }) as unknown as MediaTrackSettings,
    applyConstraints: async (constraints?: MediaTrackConstraints) => {
      appliedConstraintsList.push(constraints);
      const adv = (constraints?.advanced?.[0] ?? {}) as Record<string, unknown>;
      if (typeof adv.focusMode === 'string') {
        currentMode = adv.focusMode;
      }
    },
  } as unknown as MediaStreamTrack;

  const genuineCaps = detectCameraFocusCapabilities(genuineTrack);
  assert.equal(genuineCaps.supportsFocusLock, true);

  const ptResult = await triggerPointAutofocus({
    track: genuineTrack,
    capabilities: genuineCaps,
    point: { x: 0.25, y: 0.75 },
    targetEv: 0.5,
  });
  assert.equal(ptResult.pointApplied, true);
  assert.equal(ptResult.exposureApplied, true);
  assert.equal(ptResult.appliedEv, 0.5);

  const lockResult = await lockCameraFocus({ track: genuineTrack, capabilities: genuineCaps });
  assert.equal(lockResult.locked, true);
  assert.equal(lockResult.modeUsed, 'manual');

  await unlockCameraFocus({ track: genuineTrack, capabilities: genuineCaps });
  assert.equal(currentMode, 'continuous');
  assert.ok(appliedConstraintsList.length >= 3);
});

test('computeSafeExposureCompensation brightens dim frames safely and pulls back overexposed highlights', () => {
  // Dim scene with no highlight clipping -> boost EV conservatively
  const dimEv = computeSafeExposureCompensation({
    meanLuminance: 65,
    highlightRatio: 0.0,
    minEv: -2,
    maxEv: 2,
    step: 0.25,
    currentEv: 0,
  });
  assert.ok(dimEv > 0 && dimEv <= 1.0, `Expected positive safe EV, got ${dimEv}`);

  // Overexposed/glare scene -> pull EV down
  const glareEv = computeSafeExposureCompensation({
    meanLuminance: 230,
    highlightRatio: 0.28,
    minEv: -2,
    maxEv: 2,
    step: 0.25,
    currentEv: 0,
  });
  assert.ok(glareEv < 0, `Expected negative EV to prevent overexposure, got ${glareEv}`);

  // Well-exposed scene -> neutral EV
  const balancedEv = computeSafeExposureCompensation({
    meanLuminance: 165,
    highlightRatio: 0.02,
    minEv: -2,
    maxEv: 2,
    step: 0.25,
    currentEv: 0,
  });
  assert.equal(balancedEv, 0);
});

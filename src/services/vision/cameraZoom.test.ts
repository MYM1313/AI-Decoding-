import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMERA_ZOOM_PRESETS,
  CAMERA_ZOOM_STORAGE_KEY,
  clampCameraZoom,
  computeTargetHardwareZoom,
  DEFAULT_CAMERA_ZOOM,
  findPrimaryBackDevice,
  findUltraWideBackDevice,
  formatZoomLabel,
  loadSavedCameraZoom,
  resolveCameraZoomCapabilities,
  resolveCameraZoomPlan,
  saveCameraZoom,
} from './cameraZoom';

test('CAMERA_ZOOM_PRESETS and formatting cover 0.5x to 3.0x accurately with 0.95x default', () => {
  assert.equal(DEFAULT_CAMERA_ZOOM, 0.95);
  assert.deepEqual([...CAMERA_ZOOM_PRESETS], [0.5, 0.95, 1.0, 1.1, 1.2, 1.3, 1.5, 2.0, 2.5, 3.0]);
  assert.equal(clampCameraZoom(0.1), 0.5);
  assert.equal(clampCameraZoom(5.0), 3.0);
  assert.equal(clampCameraZoom(Number.NaN), 0.95);
  assert.equal(clampCameraZoom(1.37), 1.37);
  assert.equal(formatZoomLabel(0.5), '0.5×');
  assert.equal(formatZoomLabel(0.95), '0.95×');
  assert.equal(formatZoomLabel(1), '1.0×');
  assert.equal(formatZoomLabel(1.25), '1.25×');
  assert.equal(formatZoomLabel(3), '3.0×');
});

test('computeTargetHardwareZoom clamps and snaps cleanly within device bounds', () => {
  assert.equal(computeTargetHardwareZoom('0.5x', 0.5, 8), 0.5);
  assert.equal(computeTargetHardwareZoom('1x', 0.5, 8), 1);
  assert.equal(computeTargetHardwareZoom(2.5, 1, 5, 0.1), 2.5);
  assert.equal(computeTargetHardwareZoom(3.0, 1, 2.0, 0.1), 2);
  assert.equal(computeTargetHardwareZoom(0.5, 1, 5), 1);
});

test('findUltraWideBackDevice matches ultra-wide lenses while ignoring front and telephoto', () => {
  const devices = [
    { deviceId: 'front-1', kind: 'videoinput', label: 'Front Ultra Wide Camera' },
    { deviceId: 'tele-1', kind: 'videoinput', label: 'Back Telephoto Camera' },
    { deviceId: 'main-1', kind: 'videoinput', label: 'Back Camera' },
    { deviceId: 'uw-1', kind: 'videoinput', label: 'Back Ultra Wide Camera' },
  ];

  const uw = findUltraWideBackDevice(devices);
  assert.deepEqual(uw, { deviceId: 'uw-1', label: 'Back Ultra Wide Camera' });

  const primary = findPrimaryBackDevice(devices, uw?.deviceId ?? null);
  assert.deepEqual(primary, { deviceId: 'main-1', label: 'Back Camera' });
});

test('resolveCameraZoomCapabilities selects zoom-constraint, multi-lens-device, or fallback accurately', () => {
  const constraintCaps = resolveCameraZoomCapabilities({
    zoomRange: { min: 0.5, max: 10, step: 0.1 },
    devices: [{ deviceId: 'back-0', kind: 'videoinput', label: 'camera2 0, facing back' }],
    facingMode: 'environment',
    currentDeviceId: 'back-0',
  });
  assert.equal(constraintCaps.mode, 'zoom-constraint');
  assert.equal(constraintCaps.supportsHalfXConstraint, true);
  assert.equal(constraintCaps.zoomStep, 0.1);

  const multiLensCaps = resolveCameraZoomCapabilities({
    zoomRange: { min: 1, max: 5 },
    devices: [
      { deviceId: 'back-main', kind: 'videoinput', label: 'Back Camera' },
      { deviceId: 'back-uw', kind: 'videoinput', label: 'Back Ultra Wide Camera' },
    ],
    facingMode: 'environment',
    currentDeviceId: 'back-main',
  });
  assert.equal(multiLensCaps.mode, 'multi-lens-device');
  assert.equal(multiLensCaps.ultraWideDeviceId, 'back-uw');
  assert.equal(multiLensCaps.primaryBackDeviceId, 'back-main');

  const frontCaps = resolveCameraZoomCapabilities({
    zoomRange: null,
    devices: [{ deviceId: 'back-uw', kind: 'videoinput', label: 'Back Ultra Wide Camera' }],
    facingMode: 'user',
    currentDeviceId: 'front-0',
  });
  assert.equal(frontCaps.mode, 'single-lens-fallback');
  assert.equal(frontCaps.ultraWideDeviceId, null);
});

test('resolveCameraZoomPlan uses native hardware zoom, hybrid digital fallback, and no-restart scrubbing', () => {
  const fullHwCaps = resolveCameraZoomCapabilities({
    zoomRange: { min: 0.5, max: 6, step: 0.05 },
    devices: [{ deviceId: 'back-0', kind: 'videoinput', label: 'Back Camera' }],
    facingMode: 'environment',
    currentDeviceId: 'back-0',
  });

  const plan05 = resolveCameraZoomPlan({
    desiredZoom: 0.5,
    capabilities: fullHwCaps,
    facingMode: 'environment',
    activeDeviceId: 'back-0',
  });
  assert.equal(plan05.strategy, 'native-hardware');
  assert.equal(plan05.targetHardwareZoom, 0.5);
  assert.equal(plan05.digitalZoomScale, 1);
  assert.equal(plan05.requiresLensSwitchTo, null);

  const limitedHwCaps = resolveCameraZoomCapabilities({
    zoomRange: { min: 1, max: 2, step: 0.1 },
    devices: [{ deviceId: 'back-0', kind: 'videoinput', label: 'Back Camera' }],
    facingMode: 'environment',
    currentDeviceId: 'back-0',
  });

  const planHybrid = resolveCameraZoomPlan({
    desiredZoom: 3.0,
    capabilities: limitedHwCaps,
    facingMode: 'environment',
    activeDeviceId: 'back-0',
  });
  assert.equal(planHybrid.strategy, 'hybrid-digital');
  assert.equal(planHybrid.targetHardwareZoom, 2);
  assert.equal(planHybrid.digitalZoomScale, 1.5);

  const noHwCaps = resolveCameraZoomCapabilities({
    zoomRange: null,
    devices: [{ deviceId: 'webcam-1', kind: 'videoinput', label: 'USB Webcam' }],
    facingMode: 'environment',
    currentDeviceId: 'webcam-1',
  });

  const planDigital25 = resolveCameraZoomPlan({
    desiredZoom: 2.5,
    capabilities: noHwCaps,
    facingMode: 'environment',
    activeDeviceId: 'webcam-1',
  });
  assert.equal(planDigital25.strategy, 'digital-fallback');
  assert.equal(planDigital25.targetHardwareZoom, null);
  assert.equal(planDigital25.digitalZoomScale, 2.5);

  const planWidest = resolveCameraZoomPlan({
    desiredZoom: 0.5,
    capabilities: noHwCaps,
    facingMode: 'environment',
    activeDeviceId: 'webcam-1',
  });
  assert.equal(planWidest.strategy, 'widest-available');
  assert.equal(planWidest.digitalZoomScale, 1);
  assert.equal(planWidest.effectiveZoom, 1);
});

test('resolveCameraZoomPlan avoids restarting camera mid-drag on multi-lens devices until committed', () => {
  const multiCaps = resolveCameraZoomCapabilities({
    zoomRange: { min: 1, max: 4 },
    devices: [
      { deviceId: 'back-main', kind: 'videoinput', label: 'Back Camera' },
      { deviceId: 'back-uw', kind: 'videoinput', label: 'Back Ultra Wide Camera' },
    ],
    facingMode: 'environment',
    currentDeviceId: 'back-main',
  });

  const dragPlan = resolveCameraZoomPlan({
    desiredZoom: 0.5,
    capabilities: multiCaps,
    facingMode: 'environment',
    activeDeviceId: 'back-main',
    allowMultiLensSwitch: false,
  });
  assert.equal(dragPlan.requiresLensSwitchTo, null);

  const commitPlan = resolveCameraZoomPlan({
    desiredZoom: 0.5,
    capabilities: multiCaps,
    facingMode: 'environment',
    activeDeviceId: 'back-main',
    allowMultiLensSwitch: true,
  });
  assert.equal(commitPlan.requiresLensSwitchTo, 'ultra-wide');

  const default095Plan = resolveCameraZoomPlan({
    desiredZoom: DEFAULT_CAMERA_ZOOM,
    capabilities: multiCaps,
    facingMode: 'environment',
    activeDeviceId: 'back-main',
    allowMultiLensSwitch: true,
  });
  assert.equal(default095Plan.requiresLensSwitchTo, null);
  assert.equal(default095Plan.strategy, 'widest-available');

  const sub1HwCaps = resolveCameraZoomCapabilities({
    zoomRange: { min: 0.9, max: 5, step: 0.05 },
    devices: [{ deviceId: 'back-main', kind: 'videoinput', label: 'Back Camera' }],
    facingMode: 'environment',
    currentDeviceId: 'back-main',
  });
  const native095Plan = resolveCameraZoomPlan({
    desiredZoom: DEFAULT_CAMERA_ZOOM,
    capabilities: sub1HwCaps,
    facingMode: 'environment',
    activeDeviceId: 'back-main',
  });
  assert.equal(native095Plan.strategy, 'native-hardware');
  assert.equal(native095Plan.targetHardwareZoom, 0.95);
});

test('loadSavedCameraZoom and saveCameraZoom remember the last selected zoom and handle edge cases safely', () => {
  const map = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };

  // First visit with no saved value falls back to default
  assert.equal(loadSavedCameraZoom(mockStorage), DEFAULT_CAMERA_ZOOM);

  // Saving 0.7 or 0.75 restores the exact same value on next load
  assert.equal(saveCameraZoom(0.7, mockStorage), 0.7);
  assert.equal(map.get(CAMERA_ZOOM_STORAGE_KEY), '0.7');
  assert.equal(loadSavedCameraZoom(mockStorage), 0.7);

  assert.equal(saveCameraZoom(0.75, mockStorage), 0.75);
  assert.equal(loadSavedCameraZoom(mockStorage), 0.75);

  assert.equal(saveCameraZoom(1.85, mockStorage), 1.85);
  assert.equal(loadSavedCameraZoom(mockStorage), 1.85);

  // Out-of-bounds values are clamped cleanly
  assert.equal(saveCameraZoom(0.1, mockStorage), 0.5);
  assert.equal(loadSavedCameraZoom(mockStorage), 0.5);
  assert.equal(saveCameraZoom(9.9, mockStorage), 3.0);
  assert.equal(loadSavedCameraZoom(mockStorage), 3.0);

  // Corrupt or invalid stored values fall back safely
  map.set(CAMERA_ZOOM_STORAGE_KEY, 'not-a-number');
  assert.equal(loadSavedCameraZoom(mockStorage), DEFAULT_CAMERA_ZOOM);
  map.set(CAMERA_ZOOM_STORAGE_KEY, '');
  assert.equal(loadSavedCameraZoom(mockStorage), DEFAULT_CAMERA_ZOOM);

  // Null or throwing storage never crashes
  assert.equal(loadSavedCameraZoom(null), DEFAULT_CAMERA_ZOOM);
  assert.equal(saveCameraZoom(0.7, null), 0.7);
  const throwingStorage = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('quota exceeded');
    },
  };
  assert.equal(loadSavedCameraZoom(throwingStorage), DEFAULT_CAMERA_ZOOM);
  assert.equal(saveCameraZoom(0.8, throwingStorage), 0.8);
});

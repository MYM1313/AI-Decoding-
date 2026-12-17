import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMERA_ZOOM_PRESETS,
  clampCameraZoom,
  computeTargetHardwareZoom,
  findPrimaryBackDevice,
  findUltraWideBackDevice,
  formatZoomLabel,
  resolveCameraZoomCapabilities,
  resolveCameraZoomPlan,
} from './cameraZoom';

test('CAMERA_ZOOM_PRESETS and formatting cover 0.5x to 3.0x accurately', () => {
  assert.deepEqual([...CAMERA_ZOOM_PRESETS], [0.5, 1.0, 1.1, 1.2, 1.3, 1.5, 2.0, 2.5, 3.0]);
  assert.equal(clampCameraZoom(0.1), 0.5);
  assert.equal(clampCameraZoom(5.0), 3.0);
  assert.equal(clampCameraZoom(1.37), 1.37);
  assert.equal(formatZoomLabel(0.5), '0.5×');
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
});

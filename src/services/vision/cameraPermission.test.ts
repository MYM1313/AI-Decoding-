import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyCameraInitializationError,
  normalizeCameraPermissionState,
  queryCameraPermissionStatus,
  resolveCameraStartingCopy,
  shouldRequestNewCameraStream,
  type NavigatorPermissionLike,
} from './cameraPermission';

test('normalizeCameraPermissionState maps standard states cleanly', () => {
  assert.equal(normalizeCameraPermissionState('granted'), 'granted');
  assert.equal(normalizeCameraPermissionState('denied'), 'denied');
  assert.equal(normalizeCameraPermissionState('prompt'), 'prompt');
  assert.equal(normalizeCameraPermissionState('unexpected'), 'unsupported');
  assert.equal(normalizeCameraPermissionState(undefined), 'unsupported');
});

test('queryCameraPermissionStatus resolves permission state safely without throwing', async () => {
  const grantedNav: NavigatorPermissionLike = {
    permissions: {
      query: async () => ({ state: 'granted' }),
    },
  };
  const resGranted = await queryCameraPermissionStatus(grantedNav);
  assert.equal(resGranted.state, 'granted');
  assert.ok(resGranted.statusObj);

  const throwingNav: NavigatorPermissionLike = {
    permissions: {
      query: async () => {
        throw new Error('Camera permission descriptor unsupported');
      },
    },
  };
  const resUnsupported = await queryCameraPermissionStatus(throwingNav);
  assert.equal(resUnsupported.state, 'unsupported');
  assert.equal(resUnsupported.statusObj, null);
});

test('shouldRequestNewCameraStream never re-requests permission once granted and matching live track is active', () => {
  assert.equal(
    shouldRequestNewCameraStream({
      hasLiveStreamTrack: true,
      permissionState: 'granted',
      permissionGrantedInSession: true,
      currentDeviceId: 'rear-1',
      targetDeviceId: 'rear-1',
      currentFacing: 'environment',
      targetFacing: 'environment',
    }),
    false
  );

  // Switching device explicitly still requests the chosen lens
  assert.equal(
    shouldRequestNewCameraStream({
      hasLiveStreamTrack: true,
      permissionState: 'granted',
      permissionGrantedInSession: true,
      currentDeviceId: 'rear-1',
      targetDeviceId: 'front-2',
      currentFacing: 'environment',
      targetFacing: 'user',
    }),
    true
  );

  // Inactive / stopped stream must re-acquire
  assert.equal(
    shouldRequestNewCameraStream({
      hasLiveStreamTrack: false,
      permissionState: 'granted',
      permissionGrantedInSession: true,
      currentDeviceId: 'rear-1',
      targetDeviceId: 'rear-1',
      currentFacing: 'environment',
      targetFacing: 'environment',
    }),
    true
  );
});

test('resolveCameraStartingCopy opens directly when already granted and requests immediately when prompt', () => {
  const grantedCopy = resolveCameraStartingCopy('granted', false);
  assert.match(grantedCopy.title, /Opening Camera/i);
  assert.match(grantedCopy.subtitle, /already granted/i);

  const promptCopy = resolveCameraStartingCopy('prompt', false);
  assert.match(promptCopy.title, /Requesting Camera Access/i);
  assert.match(promptCopy.subtitle, /prompt/i);
});

test('classifyCameraInitializationError provides actionable browser settings guidance for denied desktop and mobile browsers', () => {
  const desktopDenied = classifyCameraInitializationError(
    { name: 'NotAllowedError', message: 'Permission denied' },
    { isSecureContext: true, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/128.0' }
  );
  assert.equal(desktopDenied.state, 'permission-denied');
  assert.match(desktopDenied.message, /browser settings/i);
  assert.ok(desktopDenied.settingsSteps.some((s) => /address bar/i.test(s)));
  assert.ok(desktopDenied.settingsSteps.some((s) => /Allow/i.test(s)));

  const mobileDenied = classifyCameraInitializationError(
    { name: 'PermissionDeniedError' },
    { isSecureContext: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }
  );
  assert.equal(mobileDenied.state, 'permission-denied');
  assert.ok(mobileDenied.settingsSteps.some((s) => /mobile|Settings/i.test(s)));

  const missingCam = classifyCameraInitializationError({ name: 'NotFoundError' });
  assert.equal(missingCam.state, 'unavailable');
  assert.match(missingCam.title, /No Camera Found/i);

  const busyCam = classifyCameraInitializationError({ name: 'NotReadableError' });
  assert.equal(busyCam.state, 'in-use');
  assert.match(busyCam.title, /Camera Busy/i);

  const insecure = classifyCameraInitializationError(
    { name: 'SecurityError' },
    { isSecureContext: false }
  );
  assert.equal(insecure.state, 'unsupported');
  assert.match(insecure.message, /HTTPS/i);
});

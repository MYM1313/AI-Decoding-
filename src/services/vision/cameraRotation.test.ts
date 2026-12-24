import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeRotatedCropDimensions,
  computeRotatedVideoLayout,
  getNextCameraRotation,
  loadSavedCameraRotation,
  normalizeCameraRotation,
  resolveEffectiveCameraRotation,
  saveCameraRotation,
} from './cameraRotation.ts';

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(i: number) {
      return Array.from(map.keys())[i] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

test('resolveEffectiveCameraRotation keeps portrait streams upright (0deg) by default and honors manual overrides', () => {
  assert.equal(
    resolveEffectiveCameraRotation({ manualRotation: null, videoWidth: 720, videoHeight: 1280 }),
    0
  );
  assert.equal(
    resolveEffectiveCameraRotation({ manualRotation: null, videoWidth: 1280, videoHeight: 720 }),
    0
  );
  assert.equal(
    resolveEffectiveCameraRotation({ manualRotation: 270, videoWidth: 720, videoHeight: 1280 }),
    270
  );
  assert.equal(
    resolveEffectiveCameraRotation({ manualRotation: 90, videoWidth: 720, videoHeight: 1280 }),
    90
  );
  assert.equal(
    resolveEffectiveCameraRotation({ manualRotation: 0, videoWidth: 720, videoHeight: 1280 }),
    0
  );
});

test('computeRotatedVideoLayout swaps video box dimensions for 90/270deg turns to fill landscape cleanly', () => {
  const rot90 = computeRotatedVideoLayout({
    containerWidth: 1000,
    containerHeight: 562,
    rotation: 90,
    digitalZoom: 1,
  });
  assert.equal(rot90.isQuarterTurn, true);
  assert.equal(rot90.widthPx, 562);
  assert.equal(rot90.heightPx, 1000);
  assert.equal(rot90.transform, 'translate(-50%, -50%) rotate(90deg)');

  const rot270Zoom = computeRotatedVideoLayout({
    containerWidth: 800,
    containerHeight: 450,
    rotation: 270,
    digitalZoom: 1.5,
  });
  assert.equal(rot270Zoom.transform, 'translate(-50%, -50%) rotate(270deg) scale(1.5000)');

  const rot0 = computeRotatedVideoLayout({
    containerWidth: 800,
    containerHeight: 450,
    rotation: 0,
    digitalZoom: 1,
  });
  assert.equal(rot0.widthPx, null);
  assert.equal(rot0.heightPx, null);
  assert.equal(rot0.transform, undefined);
});

test('computeRotatedCropDimensions, cycling, and storage persistence work reliably', () => {
  assert.deepEqual(computeRotatedCropDimensions(720, 1280, 90), { width: 1280, height: 720 });
  assert.deepEqual(computeRotatedCropDimensions(720, 1280, 180), { width: 720, height: 1280 });
  assert.equal(getNextCameraRotation(0), 90);
  assert.equal(getNextCameraRotation(90), 180);
  assert.equal(getNextCameraRotation(180), 270);
  assert.equal(getNextCameraRotation(270), 0);
  assert.equal(normalizeCameraRotation('180'), 180);
  assert.equal(normalizeCameraRotation('invalid'), 0);

  const storage = makeMemoryStorage();
  assert.equal(loadSavedCameraRotation(storage), null);
  saveCameraRotation(90, storage);
  assert.equal(loadSavedCameraRotation(storage), 90);
  saveCameraRotation(null, storage);
  assert.equal(loadSavedCameraRotation(storage), null);
});

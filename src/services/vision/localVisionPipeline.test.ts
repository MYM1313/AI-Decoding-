import test from 'node:test';
import assert from 'node:assert/strict';
import { canvasToPngDataUrl } from './localVisionPipeline';

test('canvasToPngDataUrl synchronously snapshots non-empty canvas into a PNG data URL without toBlob or FileReader', () => {
  const sampleBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
  const fakeCanvas = {
    width: 320,
    height: 180,
    toDataURL: (mime?: string) => {
      assert.equal(mime, 'image/png');
      return `data:image/png;base64,${sampleBase64}`;
    },
    toBlob: () => {
      throw new Error('toBlob must not be called');
    },
  } as unknown as HTMLCanvasElement;

  const dataUrl = canvasToPngDataUrl(fakeCanvas);
  assert.equal(dataUrl, `data:image/png;base64,${sampleBase64}`);
});

test('canvasToPngDataUrl rejects zero-dimension or invalid canvases cleanly before OCR worker', () => {
  const zeroCanvas = {
    width: 0,
    height: 180,
    toDataURL: () => 'data:,',
  } as unknown as HTMLCanvasElement;

  assert.throws(() => canvasToPngDataUrl(zeroCanvas), /zero-dimension/i);

  const emptyDataUrlCanvas = {
    width: 100,
    height: 100,
    toDataURL: () => 'data:,',
  } as unknown as HTMLCanvasElement;

  assert.throws(() => canvasToPngDataUrl(emptyDataUrlCanvas), /valid PNG image/i);
});

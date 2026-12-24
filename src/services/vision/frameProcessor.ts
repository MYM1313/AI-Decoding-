import type { NormalizedBoundingBox, ScanRegion } from '../../types/study';
import { devLog } from '../../utils/devLogger';
import {
  buildSignatureFromGrayscale,
  type FrameThumbSignature,
} from './sceneChangeDetector';
import { buildDarkInkZonesFromGrayscale } from './darkInkZoneDetector';
import {
  classifyFrameVisibility,
  computeSmartQuestionCropRect,
  DEFAULT_SCAN_REGION,
  detectRepeatingWatermarkNoise,
  mapScanRegionToSourceRect,
  preprocessRgbaForOcr,
  type AdaptiveEnhanceMetrics,
  type FrameVisibilityStatus,
  type SourceCropRect,
} from './scanGeometry';
import {
  computeTightTextContentRect,
  removeRepeatingWatermarkRgba,
} from './watermarkRemover';
import {
  computeRotatedCropDimensions,
  type CameraRotationDegrees,
} from './cameraRotation';

function drawRotatedSourceToCanvas(
  ctx: CanvasRenderingContext2D,
  source: HTMLVideoElement | HTMLImageElement,
  rect: SourceCropRect,
  destWidth: number,
  destHeight: number,
  rotation: CameraRotationDegrees = 0
): void {
  if (rotation === 0) {
    ctx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, destWidth, destHeight);
    return;
  }
  ctx.save();
  if (rotation === 90) {
    ctx.translate(destWidth, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, destHeight, destWidth);
  } else if (rotation === 180) {
    ctx.translate(destWidth, destHeight);
    ctx.rotate(Math.PI);
    ctx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, destWidth, destHeight);
  } else {
    ctx.translate(0, destHeight);
    ctx.rotate(-Math.PI / 2);
    ctx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, destHeight, destWidth);
  }
  ctx.restore();
}

export interface PreparedCanvasFrame {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  isBlankFrame: boolean;
  metrics: AdaptiveEnhanceMetrics;
  meanLuminance: number;
  contrastStdDev: number;
  snapshotDataUrl?: string;
}

export interface VisionJpegCapture {
  base64: string;
  mimeType: 'image/jpeg';
  dataUrl: string;
  width: number;
  height: number;
  sizeKb: number;
  isBlankFrame: boolean;
  visibilityStatus: FrameVisibilityStatus;
  sharpnessScore: number;
  hasWatermark: boolean;
  watermarkRemoved: boolean;
  watermarkMethod?: 'periodic-template' | 'adaptive-fallback' | 'passthrough';
  residualWatermarkRatio?: number;
  removedHeader?: boolean;
  removedFooter?: boolean;
}

export interface FramePreprocessOptions {
  maxDimension: number;
  scanRegion?: ScanRegion;
  objectFit?: 'contain' | 'cover';
  viewportWidth?: number;
  viewportHeight?: number;
  digitalZoom?: number;
  rotationDegrees?: CameraRotationDegrees;
  includeSnapshotDataUrl?: boolean;
}

const THUMB_W = 96;
const THUMB_H = 72;
const HI_SAMPLE_SCALE = 4;
const HI_SAMPLE_W = THUMB_W * HI_SAMPLE_SCALE; // 384px
const HI_SAMPLE_H = THUMB_H * HI_SAMPLE_SCALE; // 288px

let thumbCanvas: HTMLCanvasElement | null = null;
let thumbCtx: CanvasRenderingContext2D | null = null;
let hiGrayBuffer: Uint8Array | null = null;
let ocrCanvas: HTMLCanvasElement | null = null;
let ocrCtx: CanvasRenderingContext2D | null = null;
let visionCanvas: HTMLCanvasElement | null = null;
let visionCtx: CanvasRenderingContext2D | null = null;
let snapCanvas: HTMLCanvasElement | null = null;
let snapCtx: CanvasRenderingContext2D | null = null;
let exposureCanvas: HTMLCanvasElement | null = null;
let exposureCtx: CanvasRenderingContext2D | null = null;

/**
 * Releases cached offscreen canvas backing stores when ending a scanning session.
 */
export function releaseFrameProcessorBuffers(): void {
  for (const canvas of [thumbCanvas, ocrCanvas, visionCanvas, snapCanvas, exposureCanvas]) {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  thumbCanvas = null;
  thumbCtx = null;
  hiGrayBuffer = null;
  ocrCanvas = null;
  ocrCtx = null;
  visionCanvas = null;
  visionCtx = null;
  snapCanvas = null;
  snapCtx = null;
  exposureCanvas = null;
  exposureCtx = null;
}

/**
 * Verifies video readiness before capturing an image frame.
 */
export function isVideoElementReady(video: HTMLVideoElement | null): video is HTMLVideoElement {
  if (!video) return false;
  return (
    video.readyState >= 2 &&
    video.videoWidth > 0 &&
    video.videoHeight > 0 &&
    !video.ended
  );
}

/**
 * Samples a 4x sharper 384x288 grayscale frame strictly inside the active scan region
 * in a single readback pass, returning both the 96x72 motion thumbnail and the
 * watermark-resistant Dark-Ink multi-zone signature (Header Question-# + Middle Text/Options + Row Widths).
 */
export function sampleVideoSignature(
  video: HTMLVideoElement,
  scanRegion: ScanRegion = DEFAULT_SCAN_REGION,
  objectFit: 'contain' | 'cover' = 'contain',
  digitalZoom = 1,
  rotationDegrees: CameraRotationDegrees = 0
): FrameThumbSignature | null {
  if (!isVideoElementReady(video)) return null;

  if (!thumbCanvas) {
    thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = HI_SAMPLE_W;
    thumbCanvas.height = HI_SAMPLE_H;
    thumbCtx = thumbCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!thumbCtx) return null;
  if (thumbCanvas.width !== HI_SAMPLE_W || thumbCanvas.height !== HI_SAMPLE_H) {
    thumbCanvas.width = HI_SAMPLE_W;
    thumbCanvas.height = HI_SAMPLE_H;
  }

  const rect = mapScanRegionToSourceRect({
    sourceWidth: video.videoWidth,
    sourceHeight: video.videoHeight,
    viewportWidth: video.clientWidth,
    viewportHeight: video.clientHeight,
    objectFit,
    region: scanRegion,
    digitalZoom,
  });

  thumbCtx.imageSmoothingEnabled = true;
  thumbCtx.imageSmoothingQuality = 'medium';
  drawRotatedSourceToCanvas(thumbCtx, video, rect, HI_SAMPLE_W, HI_SAMPLE_H, rotationDegrees);
  const { data } = thumbCtx.getImageData(0, 0, HI_SAMPLE_W, HI_SAMPLE_H);

  if (!hiGrayBuffer || hiGrayBuffer.length !== HI_SAMPLE_W * HI_SAMPLE_H) {
    hiGrayBuffer = new Uint8Array(HI_SAMPLE_W * HI_SAMPLE_H);
  }
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    hiGrayBuffer[p] = Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
  }

  const gray96 = new Uint8Array(THUMB_W * THUMB_H);
  for (let ty = 0; ty < THUMB_H; ty++) {
    const sy = ty * HI_SAMPLE_SCALE + 1;
    const srcRow = sy * HI_SAMPLE_W;
    const dstRow = ty * THUMB_W;
    for (let tx = 0; tx < THUMB_W; tx++) {
      gray96[dstRow + tx] = hiGrayBuffer[srcRow + tx * HI_SAMPLE_SCALE + 1];
    }
  }

  const baseSig = buildSignatureFromGrayscale(gray96, THUMB_W, THUMB_H);
  const darkInkZones = buildDarkInkZonesFromGrayscale(hiGrayBuffer, HI_SAMPLE_W, HI_SAMPLE_H);
  return darkInkZones ? { ...baseSig, darkInkZones } : baseSig;
}

/**
 * Samples local luminance and highlight-clipping ratio around a normalized camera sensor point
 * to guide automatic exposure adjustment without overexposing highlights.
 */
export function sampleLocalRegionExposure(
  video: HTMLVideoElement,
  camNormX: number,
  camNormY: number
): { meanLuminance: number; highlightRatio: number } | null {
  if (!isVideoElementReady(video)) return null;

  const PATCH_DIM = 48;
  if (!exposureCanvas) {
    exposureCanvas = document.createElement('canvas');
    exposureCanvas.width = PATCH_DIM;
    exposureCanvas.height = PATCH_DIM;
    exposureCtx = exposureCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!exposureCtx) return null;

  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const boxW = Math.max(24, Math.round(vw * 0.16));
  const boxH = Math.max(24, Math.round(vh * 0.16));
  const cx = Math.max(0, Math.min(1, camNormX)) * vw;
  const cy = Math.max(0, Math.min(1, camNormY)) * vh;
  const sx = Math.max(0, Math.min(vw - boxW, Math.round(cx - boxW / 2)));
  const sy = Math.max(0, Math.min(vh - boxH, Math.round(cy - boxH / 2)));

  exposureCtx.drawImage(video, sx, sy, boxW, boxH, 0, 0, PATCH_DIM, PATCH_DIM);
  const { data } = exposureCtx.getImageData(0, 0, PATCH_DIM, PATCH_DIM);
  const total = PATCH_DIM * PATCH_DIM;
  let lumSum = 0;
  let highlights = 0;

  for (let i = 0; i < data.length; i += 4) {
    const y = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    lumSum += y;
    if (y >= 245) {
      highlights += 1;
    }
  }

  return {
    meanLuminance: lumSum / total,
    highlightRatio: highlights / total,
  };
}

/**
 * Captures a crisp, scan-region-cropped, size-bounded JPEG frame from a live video or image
 * for AI Vision fallback when local OCR uncertainty is high.
 */
export function captureJpegForVision(
  source: HTMLVideoElement | HTMLImageElement,
  srcWidth: number,
  srcHeight: number,
  maxDimension = 1024,
  quality = 0.85,
  cropOptions?: {
    scanRegion?: ScanRegion;
    objectFit?: 'contain' | 'cover';
    viewportWidth?: number;
    viewportHeight?: number;
    digitalZoom?: number;
    rotationDegrees?: CameraRotationDegrees;
    explicitSourceRect?: SourceCropRect;
  }
): VisionJpegCapture {
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error('Cannot capture frame from zero-dimension source.');
  }

  const rotation = cropOptions?.rotationDegrees ?? 0;
  const rect = cropOptions?.explicitSourceRect
    ? cropOptions.explicitSourceRect
    : cropOptions?.scanRegion || (cropOptions?.digitalZoom && cropOptions.digitalZoom > 1)
      ? mapScanRegionToSourceRect({
          sourceWidth: srcWidth,
          sourceHeight: srcHeight,
          viewportWidth: cropOptions?.viewportWidth,
          viewportHeight: cropOptions?.viewportHeight,
          objectFit: cropOptions?.objectFit ?? 'contain',
          region: cropOptions?.scanRegion ?? DEFAULT_SCAN_REGION,
          digitalZoom: cropOptions?.digitalZoom,
        })
      : { sx: 0, sy: 0, sw: srcWidth, sh: srcHeight };

  const rotatedDims = computeRotatedCropDimensions(rect.sw, rect.sh, rotation);
  const maxDim = Math.max(480, Math.min(1600, maxDimension));
  const scale = Math.min(1.5, maxDim / Math.max(rotatedDims.width, rotatedDims.height));
  const targetScale = scale > 1 ? Math.min(1.35, scale) : scale;
  const width = Math.max(1, Math.round(rotatedDims.width * targetScale));
  const height = Math.max(1, Math.round(rotatedDims.height * targetScale));

  if (!visionCanvas) {
    visionCanvas = document.createElement('canvas');
    visionCtx = visionCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!visionCanvas || !visionCtx) {
    throw new Error('Canvas 2D context is unavailable.');
  }

  if (visionCanvas.width !== width) visionCanvas.width = width;
  if (visionCanvas.height !== height) visionCanvas.height = height;

  visionCtx.imageSmoothingEnabled = true;
  visionCtx.imageSmoothingQuality = 'high';
  drawRotatedSourceToCanvas(visionCtx, source, rect, width, height, rotation);

  // Sampled luminance/contrast & Laplacian edge sharpness check
  const { data } = visionCtx.getImageData(0, 0, width, height);
  const stride = Math.max(2, Math.floor(Math.min(width, height) / 90));
  let sum = 0;
  let count = 0;
  let lapSum = 0;
  let activeLapSum = 0;
  let activeLapCount = 0;
  const lumSamples: number[] = [];

  const lumAt = (px: number, py: number) => {
    const idx = (py * width + px) * 4;
    return 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
  };

  for (let py = 1; py < height - 1; py += stride) {
    for (let px = 1; px < width - 1; px += stride) {
      const y = lumAt(px, py);
      lumSamples.push(y);
      sum += y;
      const lap = Math.abs(
        4 * y - lumAt(px - 1, py) - lumAt(px + 1, py) - lumAt(px, py - 1) - lumAt(px, py + 1)
      );
      lapSum += lap;
      if (lap >= 8) {
        activeLapSum += lap;
        activeLapCount++;
      }
      count++;
    }
  }

  const mean = sum / Math.max(1, count);
  let sqDiff = 0;
  for (const y of lumSamples) {
    const d = y - mean;
    sqDiff += d * d;
  }
  const stdDev = Math.sqrt(sqDiff / Math.max(1, count));
  const rawLapAvg = lapSum / Math.max(1, count);
  const activeLapAvg = activeLapCount >= 6 ? activeLapSum / activeLapCount : 0;
  const sharpnessScore = Math.max(rawLapAvg, activeLapAvg * 0.28);
  const visibilityStatus = classifyFrameVisibility({
    meanLuminance: mean,
    contrastStdDev: stdDev,
    sharpnessScore,
  });
  const isBlankFrame =
    visibilityStatus === 'blank' ||
    visibilityStatus === 'dark' ||
    visibilityStatus === 'glare';

  const watermarkCheck = isBlankFrame
    ? { hasWatermark: false, watermarkCellRatio: 0, lowerWatermarkCellRatio: 0 }
    : detectRepeatingWatermarkNoise(data, width, height);

  let outWidth = width;
  let outHeight = height;
  let watermarkRemoved = false;
  let watermarkMethod: 'periodic-template' | 'adaptive-fallback' | 'passthrough' = 'passthrough';
  let residualWatermarkRatio = watermarkCheck.watermarkCellRatio;
  let removedHeader = false;
  let removedFooter = false;
  let encodeQuality = quality;

  // Adaptive document text clarity enhancement + on-device watermark/chrome stripping
  if (!isBlankFrame && mean >= 70 && stdDev >= 12 && width >= 64 && height >= 64) {
    if (watermarkCheck.hasWatermark) {
      const cleaned = removeRepeatingWatermarkRgba(data, width, height);
      watermarkMethod = cleaned.method;
      residualWatermarkRatio = cleaned.afterRatio;
      removedHeader = cleaned.removedHeader;
      removedFooter = cleaned.removedFooter;

      const tight = computeTightTextContentRect(cleaned.rgba, cleaned.width, cleaned.height);
      const cropW = tight.sw;
      const cropH = tight.sh;

      // Overwrite visionCanvas strictly with the cleaned, chrome-free tight crop so raw sensitive pixels never leave RAM.
      const croppedPixels = new Uint8ClampedArray(cropW * cropH * 4);
      for (let y = 0; y < cropH; y++) {
        const srcOff = ((tight.sy + y) * cleaned.width + tight.sx) * 4;
        const dstOff = y * cropW * 4;
        croppedPixels.set(cleaned.rgba.subarray(srcOff, srcOff + cropW * 4), dstOff);
      }

      if (visionCanvas.width !== cropW) visionCanvas.width = cropW;
      if (visionCanvas.height !== cropH) visionCanvas.height = cropH;
      visionCtx.putImageData(new ImageData(croppedPixels, cropW, cropH), 0, 0);

      outWidth = cropW;
      outHeight = cropH;
      watermarkRemoved = cleaned.method !== 'passthrough' && cleaned.afterRatio <= 0.35;
      encodeQuality = Math.max(quality, 0.9);
    } else {
      const minLum = Math.max(0, mean - 2.5 * stdDev);
      const maxLum = Math.min(255, mean + 2.0 * stdDev);
      const range = Math.max(20, maxLum - minLum);

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;

        // Stretch contrast softly around text luminance to sharpen dark text against paper
        const stretchedY = Math.max(0, Math.min(255, ((y - minLum) / range) * 255));
        const delta = (stretchedY - y) * 0.35;

        data[i] = Math.max(0, Math.min(255, Math.round(r + delta)));
        data[i + 1] = Math.max(0, Math.min(255, Math.round(g + delta)));
        data[i + 2] = Math.max(0, Math.min(255, Math.round(b + delta)));
      }
      visionCtx.putImageData(new ImageData(data, width, height), 0, 0);
    }
  }

  const TARGET_MAX_BASE64_CHARS = 260_000;
  let dataUrl = visionCanvas.toDataURL('image/jpeg', encodeQuality);
  let base64 = dataUrl.split(',')[1] ?? '';

  if (base64.length > TARGET_MAX_BASE64_CHARS && quality > 0.72) {
    dataUrl = visionCanvas.toDataURL('image/jpeg', 0.72);
    base64 = dataUrl.split(',')[1] ?? '';
  }
  if (base64.length > TARGET_MAX_BASE64_CHARS && quality > 0.62) {
    dataUrl = visionCanvas.toDataURL('image/jpeg', 0.62);
    base64 = dataUrl.split(',')[1] ?? '';
  }
  if (base64.length > 340_000 && Math.max(outWidth, outHeight) > 960) {
    const downScale = 960 / Math.max(outWidth, outHeight);
    const dw = Math.max(1, Math.round(outWidth * downScale));
    const dh = Math.max(1, Math.round(outHeight * downScale));
    const tmp = document.createElement('canvas');
    tmp.width = dw;
    tmp.height = dh;
    const tmpCtx = tmp.getContext('2d');
    if (tmpCtx) {
      tmpCtx.imageSmoothingEnabled = true;
      tmpCtx.imageSmoothingQuality = 'high';
      tmpCtx.drawImage(visionCanvas, 0, 0, outWidth, outHeight, 0, 0, dw, dh);
      dataUrl = tmp.toDataURL('image/jpeg', 0.74);
      base64 = dataUrl.split(',')[1] ?? '';
      outWidth = dw;
      outHeight = dh;
    }
    tmp.width = 0;
    tmp.height = 0;
  }

  const sizeKb = Math.round((base64.length * 3) / 4 / 1024);

  devLog('vision-jpeg-capture', {
    width: outWidth,
    height: outHeight,
    sizeKb,
    isBlankFrame,
    visibilityStatus,
    sharpnessScore: Number(sharpnessScore.toFixed(2)),
    hasWatermark: watermarkCheck.hasWatermark,
    watermarkRemoved,
    watermarkMethod,
    watermarkRatio: watermarkCheck.watermarkCellRatio,
    residualWatermarkRatio,
    removedHeader,
    removedFooter,
  });

  return {
    base64,
    mimeType: 'image/jpeg',
    dataUrl,
    width: outWidth,
    height: outHeight,
    sizeKb,
    isBlankFrame,
    visibilityStatus,
    sharpnessScore: Number(sharpnessScore.toFixed(2)),
    hasWatermark: watermarkCheck.hasWatermark,
    watermarkRemoved,
    watermarkMethod,
    residualWatermarkRatio,
    removedHeader,
    removedFooter,
  };
}

/**
 * Decodes an uploaded image Blob/File and converts it to a size-bounded JPEG capture.
 */
export async function captureImageBlobForVision(
  blob: Blob,
  maxDimension = 1024
): Promise<VisionJpegCapture> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode the selected image file.'));
      el.src = objectUrl;
    });

    if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      throw new Error('Selected image has invalid dimensions.');
    }

    return captureJpegForVision(img, img.naturalWidth, img.naturalHeight, maxDimension);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Refines an already-captured frame/image JPEG tightly around the detected complete
 * question bounding box, stripping peripheral browser tabs, mobile text, sidebars,
 * and half-cut fragments before sending to Vision AI.
 */
export async function cropVisionCaptureByFocusBox(
  capture: VisionJpegCapture,
  focusBox: NormalizedBoundingBox | undefined,
  maxDimension = 1280
): Promise<VisionJpegCapture> {
  if (!focusBox || !capture.dataUrl) {
    return capture;
  }

  const cropRect = computeSmartQuestionCropRect({
    focusBox,
    sourceWidth: capture.width,
    sourceHeight: capture.height,
  });
  if (!cropRect) {
    return capture;
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode captured JPEG for smart crop.'));
      el.src = capture.dataUrl;
    });

    const smartCapture = captureJpegForVision(
      img,
      img.naturalWidth || capture.width,
      img.naturalHeight || capture.height,
      Math.min(maxDimension, 1120),
      0.82,
      { explicitSourceRect: cropRect }
    );

    if (smartCapture.isBlankFrame || !smartCapture.base64) {
      return capture;
    }

    devLog('smart-question-crop-applied', {
      from: `${capture.width}x${capture.height}`,
      to: `${smartCapture.width}x${smartCapture.height}`,
      sizeKb: smartCapture.sizeKb,
    });
    return {
      ...smartCapture,
      hasWatermark: capture.hasWatermark || smartCapture.hasWatermark,
      watermarkRemoved: capture.watermarkRemoved || smartCapture.watermarkRemoved,
      watermarkMethod: capture.watermarkRemoved
        ? capture.watermarkMethod
        : smartCapture.watermarkMethod,
      residualWatermarkRatio: capture.watermarkRemoved
        ? capture.residualWatermarkRatio
        : smartCapture.residualWatermarkRatio,
      removedHeader: capture.removedHeader || smartCapture.removedHeader,
      removedFooter: capture.removedFooter || smartCapture.removedFooter,
    };
  } catch {
    return capture;
  }
}

/**
 * Crops the scan region onto a reusable offscreen canvas, upscales small crops
 * cleanly when needed, and applies edge-preserving denoise + adaptive illumination
 * normalization for high-accuracy OCR on small text, math symbols, and uneven lighting.
 */
export function extractAndPreprocessFrame(
  source: HTMLVideoElement | HTMLImageElement,
  srcWidth: number,
  srcHeight: number,
  options: FramePreprocessOptions
): PreparedCanvasFrame {
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error('Cannot extract frame from a source with zero dimensions.');
  }

  const rect =
    options.scanRegion || (options.digitalZoom && options.digitalZoom > 1)
      ? mapScanRegionToSourceRect({
          sourceWidth: srcWidth,
          sourceHeight: srcHeight,
          viewportWidth: options.viewportWidth,
          viewportHeight: options.viewportHeight,
          objectFit: options.objectFit ?? 'contain',
          region: options.scanRegion ?? DEFAULT_SCAN_REGION,
          digitalZoom: options.digitalZoom,
        })
      : { sx: 0, sy: 0, sw: srcWidth, sh: srcHeight };

  const rotation = options.rotationDegrees ?? 0;
  const rotatedDims = computeRotatedCropDimensions(rect.sw, rect.sh, rotation);
  const maxDim = Math.max(960, Math.min(1800, options.maxDimension));
  // Gently upscale smaller crops (up to 1.85x) so 8pt-10pt text & superscripts gain OCR pixel height
  const desiredMax = Math.max(1200, maxDim);
  const rawScale = desiredMax / Math.max(rotatedDims.width, rotatedDims.height);
  const scale = rotatedDims.width < 960 ? Math.min(1.85, Math.max(1, rawScale)) : Math.min(1, rawScale);
  const width = Math.max(1, Math.round(rotatedDims.width * scale));
  const height = Math.max(1, Math.round(rotatedDims.height * scale));

  let snapshotDataUrl: string | undefined;
  if (options.includeSnapshotDataUrl) {
    if (!snapCanvas) {
      snapCanvas = document.createElement('canvas');
      snapCtx = snapCanvas.getContext('2d');
    }
    if (snapCanvas && snapCtx) {
      if (snapCanvas.width !== width) snapCanvas.width = width;
      if (snapCanvas.height !== height) snapCanvas.height = height;
      drawRotatedSourceToCanvas(snapCtx, source, rect, width, height, rotation);
      snapshotDataUrl = snapCanvas.toDataURL('image/jpeg', 0.8);
    }
  }

  if (!ocrCanvas) {
    ocrCanvas = document.createElement('canvas');
    ocrCtx = ocrCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!ocrCanvas || !ocrCtx) {
    throw new Error('Canvas 2D context is unavailable.');
  }

  if (ocrCanvas.width !== width) ocrCanvas.width = width;
  if (ocrCanvas.height !== height) ocrCanvas.height = height;

  ocrCtx.imageSmoothingEnabled = true;
  ocrCtx.imageSmoothingQuality = 'high';
  drawRotatedSourceToCanvas(ocrCtx, source, rect, width, height, rotation);

  const imageData = ocrCtx.getImageData(0, 0, width, height);
  const metrics = preprocessRgbaForOcr(imageData.data, width, height);

  if (!metrics.isBlankFrame) {
    ocrCtx.putImageData(imageData, 0, 0);
  }

  return {
    canvas: ocrCanvas,
    width,
    height,
    isBlankFrame: metrics.isBlankFrame,
    metrics,
    meanLuminance: metrics.meanLuminance,
    contrastStdDev: metrics.contrastStdDev,
    snapshotDataUrl,
  };
}

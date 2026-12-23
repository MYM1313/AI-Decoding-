import type { NormalizedBoundingBox, ScanRegion } from '../../types/study';

export const DEFAULT_SCAN_REGION: ScanRegion = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
};

export interface SourceCropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * Computes a padded pixel crop rectangle inside `baseRect` (or full source frame)
 * tightly surrounding the detected complete question(s) while discarding surrounding
 * desktop tabs, phone text, sidebars, and half-cut fragments.
 * Returns null if the focus box is degenerate or already covers nearly the entire region.
 */
export function computeSmartQuestionCropRect(params: {
  focusBox: NormalizedBoundingBox;
  sourceWidth: number;
  sourceHeight: number;
  baseRect?: SourceCropRect;
  paddingXRatio?: number;
  paddingYRatio?: number;
}): SourceCropRect | null {
  const srcW = Math.max(1, Math.round(params.sourceWidth));
  const srcH = Math.max(1, Math.round(params.sourceHeight));
  const base = params.baseRect ?? { sx: 0, sy: 0, sw: srcW, sh: srcH };
  const b = params.focusBox;

  if (
    !b ||
    !Number.isFinite(b.x) ||
    !Number.isFinite(b.y) ||
    !Number.isFinite(b.width) ||
    !Number.isFinite(b.height) ||
    b.width < 0.1 ||
    b.height < 0.06
  ) {
    return null;
  }

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const x0 = clamp01(b.x);
  const y0 = clamp01(b.y);
  const x1 = clamp01(b.x + b.width);
  const y1 = clamp01(b.y + b.height);
  const spanW = x1 - x0;
  const spanH = y1 - y0;

  if (spanW < 0.1 || spanH < 0.06) {
    return null;
  }

  const padX = Math.max(0.035, Math.min(0.12, spanW * (params.paddingXRatio ?? 0.14)));
  const padY = Math.max(0.04, Math.min(0.14, spanH * (params.paddingYRatio ?? 0.18)));

  const px0 = clamp01(x0 - padX);
  const py0 = clamp01(y0 - padY);
  const px1 = clamp01(x1 + padX);
  const py1 = clamp01(y1 + padY);

  const paddedW = px1 - px0;
  const paddedH = py1 - py0;

  // Skip unnecessary re-crop if the padded question box already spans almost the entire region
  if (paddedW >= 0.9 && paddedH >= 0.88) {
    return null;
  }

  const sx = Math.max(base.sx, Math.min(srcW - 1, base.sx + Math.round(px0 * base.sw)));
  const sy = Math.max(base.sy, Math.min(srcH - 1, base.sy + Math.round(py0 * base.sh)));
  const sw = Math.max(1, Math.min(base.sx + base.sw - sx, Math.round(paddedW * base.sw)));
  const sh = Math.max(1, Math.min(base.sy + base.sh - sy, Math.round(paddedH * base.sh)));

  if (sw < 48 || sh < 32) {
    return null;
  }

  return { sx, sy, sw, sh };
}

export type FrameVisibilityStatus =
  | 'clear'
  | 'slight-blur'
  | 'fog-or-severe-blur'
  | 'blank'
  | 'dark'
  | 'glare';

export interface AdaptiveEnhanceMetrics {
  meanLuminance: number;
  contrastStdDev: number;
  sharpnessScore: number;
  isBlankFrame: boolean;
  isLowContrast: boolean;
  isUnevenLighting: boolean;
  isBlurry: boolean;
  visibilityStatus: FrameVisibilityStatus;
}

/**
 * Classifies frame visibility so completely fogged, covered, washed-out, or blank
 * frames can warn the user immediately without wasting AI calls, while slight blur
 * is still forwarded so AI Vision can reconstruct and attempt the answer.
 */
export function classifyFrameVisibility(params: {
  meanLuminance: number;
  contrastStdDev: number;
  sharpnessScore: number;
}): FrameVisibilityStatus {
  const { meanLuminance, contrastStdDev, sharpnessScore } = params;
  if (meanLuminance < 6 || (contrastStdDev < 4.5 && meanLuminance < 40)) {
    return 'dark';
  }
  if (meanLuminance > 252 && contrastStdDev < 7) {
    return 'glare';
  }
  if (contrastStdDev < 4.5) {
    return 'blank';
  }
  if (sharpnessScore < 1.8 && contrastStdDev < 13) {
    return 'fog-or-severe-blur';
  }
  if (sharpnessScore < 6.5) {
    return 'slight-blur';
  }
  return 'clear';
}

export interface WatermarkDetectionResult {
  hasWatermark: boolean;
  watermarkCellRatio: number;
  lowerWatermarkCellRatio: number;
}

/**
 * Detects bright-background pages covered in repeating semi-transparent/gray
 * watermark stamps (e.g. tiled student name, roll number, ID, or email stamps).
 * Runs in <3ms using a 10x6 spatial grid; clean exam pages have empty lower margins
 * (~0-5% watermark cells), while watermarked exam portals exceed ~55% overall / 60% lower.
 */
export function detectRepeatingWatermarkNoise(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): WatermarkDetectionResult {
  const empty: WatermarkDetectionResult = {
    hasWatermark: false,
    watermarkCellRatio: 0,
    lowerWatermarkCellRatio: 0,
  };
  if (width < 160 || height < 120 || rgba.length < width * height * 4) {
    return empty;
  }

  const cols = 10;
  const rows = 6;
  let wmCells = 0;
  let totalCells = 0;
  let lowerWmCells = 0;
  let lowerTotalCells = 0;

  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor((0.2 + r * 0.115) * height);
    const y1 = Math.min(height, Math.floor((0.2 + (r + 1) * 0.115) * height));
    if (y1 <= y0) continue;

    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor((0.05 + c * 0.09) * width);
      const x1 = Math.min(width, Math.floor((0.05 + (c + 1) * 0.09) * width));
      if (x1 <= x0) continue;

      let lumSum = 0;
      let sampleCount = 0;
      let midGrayCount = 0;
      let darkInkCount = 0;

      for (let y = y0; y < y1; y += 2) {
        const rowOffset = y * width * 4;
        for (let x = x0; x < x1; x += 2) {
          const idx = rowOffset + x * 4;
          const lum = 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
          lumSum += lum;
          sampleCount++;
          if (lum >= 70 && lum <= 215) midGrayCount++;
          if (lum < 65) darkInkCount++;
        }
      }

      if (sampleCount < 16) continue;
      const mean = lumSum / sampleCount;
      const midRatio = midGrayCount / sampleCount;
      const darkRatio = darkInkCount / sampleCount;
      const isWmCell = mean >= 175 && midRatio >= 0.03 && midRatio <= 0.45 && darkRatio <= 0.025;

      totalCells++;
      if (isWmCell) wmCells++;
      if (r >= 3) {
        lowerTotalCells++;
        if (isWmCell) lowerWmCells++;
      }
    }
  }

  const watermarkCellRatio = totalCells > 0 ? wmCells / totalCells : 0;
  const lowerWatermarkCellRatio = lowerTotalCells > 0 ? lowerWmCells / lowerTotalCells : 0;
  const hasWatermark =
    (watermarkCellRatio >= 0.52 && lowerWatermarkCellRatio >= 0.55) ||
    lowerWatermarkCellRatio >= 0.75;

  return {
    hasWatermark,
    watermarkCellRatio: Number(watermarkCellRatio.toFixed(3)),
    lowerWatermarkCellRatio: Number(lowerWatermarkCellRatio.toFixed(3)),
  };
}

/**
 * Clamps a scan region safely within [0..1] bounds supporting full-frame scanning.
 */
export function clampScanRegion(region: ScanRegion): ScanRegion {
  const minW = 0.28;
  const minH = 0.22;
  const width = Math.max(minW, Math.min(1, Number.isFinite(region.width) ? region.width : 1));
  const height = Math.max(minH, Math.min(1, Number.isFinite(region.height) ? region.height : 1));
  const x = Math.max(0, Math.min(1 - width, Number.isFinite(region.x) ? region.x : 0));
  const y = Math.max(0, Math.min(1 - height, Number.isFinite(region.y) ? region.y : 0));

  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

/**
 * Maps a normalized ScanRegion over the video frame box (rendered with object-contain
 * or object-cover inside a viewport) onto exact source pixels in the raw video/image.
 */
export function mapScanRegionToSourceRect(params: {
  sourceWidth: number;
  sourceHeight: number;
  viewportWidth?: number;
  viewportHeight?: number;
  objectFit?: 'contain' | 'cover';
  region: ScanRegion;
  digitalZoom?: number;
}): SourceCropRect {
  const srcW = Math.max(1, Math.round(params.sourceWidth));
  const srcH = Math.max(1, Math.round(params.sourceHeight));
  const reg = clampScanRegion(params.region);
  const dZoom =
    typeof params.digitalZoom === 'number' &&
    Number.isFinite(params.digitalZoom) &&
    params.digitalZoom > 1
      ? Math.min(4, params.digitalZoom)
      : 1;

  const vw = params.viewportWidth ?? 0;
  const vh = params.viewportHeight ?? 0;

  if (vw <= 0 || vh <= 0 || params.objectFit !== 'cover') {
    // With object-contain, if the overlay sits directly on the fitted media box
    // (or directly spans the natural source proportions), map 1:1 to source coordinates.
    const zoomedW = srcW / dZoom;
    const zoomedH = srcH / dZoom;
    const baseX = (srcW - zoomedW) / 2;
    const baseY = (srcH - zoomedH) / 2;
    const sx = Math.max(0, Math.min(srcW - 1, Math.round(baseX + reg.x * zoomedW)));
    const sy = Math.max(0, Math.min(srcH - 1, Math.round(baseY + reg.y * zoomedH)));
    const sw = Math.max(1, Math.min(srcW - sx, Math.round(reg.width * zoomedW)));
    const sh = Math.max(1, Math.min(srcH - sy, Math.round(reg.height * zoomedH)));
    return { sx, sy, sw, sh };
  }

  // With object-cover, compute the visible source slice inside the viewport first
  const srcAspect = srcW / srcH;
  const viewAspect = vw / vh;

  let visX = 0;
  let visY = 0;
  let visW = srcW;
  let visH = srcH;

  if (srcAspect > viewAspect) {
    // Video is wider than viewport: left & right edges cropped
    visW = Math.round(srcH * viewAspect);
    visX = Math.round((srcW - visW) / 2);
  } else if (srcAspect < viewAspect) {
    // Video is taller than viewport: top & bottom edges cropped
    visH = Math.round(srcW / viewAspect);
    visY = Math.round((srcH - visH) / 2);
  }

  // Apply centered CSS digital zoom crop inside the visible slice
  if (dZoom > 1) {
    const zoomedVisW = visW / dZoom;
    const zoomedVisH = visH / dZoom;
    visX = visX + (visW - zoomedVisW) / 2;
    visY = visY + (visH - zoomedVisH) / 2;
    visW = zoomedVisW;
    visH = zoomedVisH;
  }

  const sx = Math.max(0, Math.min(srcW - 1, Math.round(visX + reg.x * visW)));
  const sy = Math.max(0, Math.min(srcH - 1, Math.round(visY + reg.y * visH)));
  const sw = Math.max(1, Math.min(srcW - sx, Math.round(reg.width * visW)));
  const sh = Math.max(1, Math.min(srcH - sy, Math.round(reg.height * visH)));

  return { sx, sy, sw, sh };
}

/**
 * Applies careful 3x3 edge-preserving noise smoothing, local illumination normalization
 * (via integral image), and soft adaptive contrast enhancement to an RGBA buffer in-place.
 * Designed for OCR legibility on small text, math symbols, uneven lighting, and slight blur
 * without producing harsh haloing or broken thin strokes.
 */
export function preprocessRgbaForOcr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): AdaptiveEnhanceMetrics {
  const pixelCount = width * height;
  if (pixelCount <= 0 || rgba.length < pixelCount * 4) {
    return {
      meanLuminance: 0,
      contrastStdDev: 0,
      sharpnessScore: 0,
      isBlankFrame: true,
      isLowContrast: true,
      isUnevenLighting: false,
      isBlurry: true,
      visibilityStatus: 'blank',
    };
  }

  // 1. Perceptual BT.709 grayscale conversion
  const gray = new Float32Array(pixelCount);
  let sum = 0;
  let minVal = 255;
  let maxVal = 0;

  for (let i = 0, p = 0; p < pixelCount; i += 4, p++) {
    const y = 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
    gray[p] = y;
    sum += y;
    if (y < minVal) minVal = y;
    if (y > maxVal) maxVal = y;
  }

  const meanLuminance = sum / pixelCount;

  // Compute global contrast & edge-aware Laplacian sharpness (sampled stride for speed)
  let sqDiffSum = 0;
  let lapSum = 0;
  let lapCount = 0;
  let activeLapSum = 0;
  let activeLapCount = 0;
  const stride = Math.max(1, Math.floor(Math.min(width, height) / 140));

  for (let y = 1; y < height - 1; y += stride) {
    const row = y * width;
    for (let x = 1; x < width - 1; x += stride) {
      const idx = row + x;
      const diff = gray[idx] - meanLuminance;
      sqDiffSum += diff * diff;

      const lap = Math.abs(
        4 * gray[idx] - gray[idx - 1] - gray[idx + 1] - gray[idx - width] - gray[idx + width]
      );
      lapSum += lap;
      lapCount++;
      if (lap >= 8) {
        activeLapSum += lap;
        activeLapCount++;
      }
    }
  }

  const contrastStdDev = Math.sqrt(sqDiffSum / Math.max(1, lapCount));
  const rawLapAvg = lapSum / Math.max(1, lapCount);
  // Sparse white-background pages have mostly zero-Laplacian background; measure active edge crispness too
  const activeLapAvg = activeLapCount >= 6 ? activeLapSum / activeLapCount : 0;
  const sharpnessScore = Math.max(rawLapAvg, activeLapAvg * 0.28);

  const visibilityStatus = classifyFrameVisibility({
    meanLuminance,
    contrastStdDev,
    sharpnessScore,
  });
  const isBlankFrame =
    visibilityStatus === 'blank' ||
    visibilityStatus === 'dark' ||
    visibilityStatus === 'glare';
  const dynamicRange = maxVal - minVal;
  const isLowContrast = contrastStdDev < 22 && dynamicRange < 155;
  const isBlurry = sharpnessScore < 6.5;

  if (isBlankFrame) {
    return {
      meanLuminance,
      contrastStdDev,
      sharpnessScore,
      isBlankFrame: true,
      isLowContrast,
      isUnevenLighting: false,
      isBlurry,
      visibilityStatus,
    };
  }

  // 2. Gentle 3x3 edge-preserving noise suppression (preserves thin math strokes)
  const denoised = new Float32Array(pixelCount);
  denoised.set(gray);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      const c = gray[idx];
      const nAvg =
        (gray[idx - 1] + gray[idx + 1] + gray[idx - width] + gray[idx + width]) * 0.25;
      // Only blend high-frequency isolated grain; keep crisp glyph edges intact
      const edgeDelta = Math.abs(c - nAvg);
      if (edgeDelta > 4 && edgeDelta < 22) {
        denoised[idx] = 0.72 * c + 0.28 * nAvg;
      }
    }
  }

  // 3. Fast summed-area table (integral image) to measure uneven lighting & local background
  const integral = new Float64Array((width + 1) * (height + 1));
  const iw = width + 1;
  for (let y = 1; y <= height; y++) {
    let rowSum = 0;
    const srcRow = (y - 1) * width;
    const dstRow = y * iw;
    const prevRow = (y - 1) * iw;
    for (let x = 1; x <= width; x++) {
      rowSum += denoised[srcRow + (x - 1)];
      integral[dstRow + x] = integral[prevRow + x] + rowSum;
    }
  }

  // Check lighting uniformity across quadrants
  const qW = Math.max(1, Math.floor(width / 2));
  const qH = Math.max(1, Math.floor(height / 2));
  const boxMean = (x0: number, y0: number, x1: number, y1: number) => {
    const area = Math.max(1, (x1 - x0) * (y1 - y0));
    const s =
      integral[y1 * iw + x1] -
      integral[y0 * iw + x1] -
      integral[y1 * iw + x0] +
      integral[y0 * iw + x0];
    return s / area;
  };
  const quadrantMeans = [
    boxMean(0, 0, qW, qH),
    boxMean(qW, 0, width, qH),
    boxMean(0, qH, qW, height),
    boxMean(qW, qH, width, height),
  ];
  const lightingSpread = Math.max(...quadrantMeans) - Math.min(...quadrantMeans);
  const isUnevenLighting = lightingSpread > 24;

  // 4. Local adaptive contrast normalization + soft Sauvola thresholding
  const radius = Math.max(10, Math.min(28, Math.round(Math.min(width, height) * 0.032)));
  const effectiveMin = Math.max(0, minVal + (maxVal - minVal) * 0.03);
  const effectiveMax = Math.min(255, maxVal - (maxVal - minVal) * 0.02);
  const globalRange = Math.max(24, effectiveMax - effectiveMin);

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    const row = y * width;

    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const localMean = boxMean(x0, y0, x1, y1);
      const val = denoised[row + x];

      let enhanced: number;
      if (isUnevenLighting || isLowContrast) {
        // Illumination-normalized soft contrast: brightens shadowed background while keeping
        // anti-aliased thin strokes (superscripts, subscripts, +, =, fractions) readable.
        const ratio = (val + 16) / (localMean + 16);
        const normVal = Math.max(0, Math.min(255, ratio * 212));
        // Soft S-curve around 165 to separate ink from paper without jagged 1-bit artifacts
        enhanced =
          normVal < 155
            ? Math.max(0, normVal * 0.72)
            : Math.min(255, 112 + ((normVal - 155) / 100) * 143);
      } else {
        // Clean global percentile contrast stretch + mild local background lift
        const stretched = ((val - effectiveMin) * 255) / globalRange;
        const localLift = val - localMean > 8 ? 10 : 0;
        enhanced = Math.max(0, Math.min(255, stretched + localLift));
      }

      const outByte = Math.round(enhanced);
      const outIdx = (row + x) * 4;
      rgba[outIdx] = outByte;
      rgba[outIdx + 1] = outByte;
      rgba[outIdx + 2] = outByte;
      rgba[outIdx + 3] = 255;
    }
  }

  // 5. Gentle unsharp edge crispness boost for blurry/soft frames (avoids amplifying background noise)
  if ((isBlurry || sharpnessScore < 9.5) && width >= 16 && height >= 16) {
    const baseCopy = new Uint8Array(pixelCount);
    for (let p = 0; p < pixelCount; p++) {
      baseCopy[p] = rgba[p * 4];
    }
    const strength = isBlurry ? 0.52 : 0.28;
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        const center = baseCopy[idx];
        const blur4 =
          (baseCopy[idx - 1] + baseCopy[idx + 1] + baseCopy[idx - width] + baseCopy[idx + width]) *
          0.25;
        const highFreq = center - blur4;
        if (Math.abs(highFreq) >= 5) {
          const sharpened = Math.max(0, Math.min(255, Math.round(center + highFreq * strength)));
          const outIdx = idx * 4;
          rgba[outIdx] = sharpened;
          rgba[outIdx + 1] = sharpened;
          rgba[outIdx + 2] = sharpened;
        }
      }
    }
  }

  return {
    meanLuminance,
    contrastStdDev,
    sharpnessScore,
    isBlankFrame: false,
    isLowContrast,
    isUnevenLighting,
    isBlurry,
    visibilityStatus,
  };
}

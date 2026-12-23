/**
 * Pure zero-DOM RGBA watermark & exam-portal chrome removal engine.
 * Designed to run 100% locally in browser RAM (and directly testable in Node)
 * before any OCR or Vision AI request leaves the device.
 */

import { detectRepeatingWatermarkNoise, type SourceCropRect } from './scanGeometry';

export interface PortalContentBounds extends SourceCropRect {
  removedHeader: boolean;
  removedFooter: boolean;
}

export interface WatermarkPeriodResult {
  dx: number;
  dy: number;
  corrX: number;
  corrY: number;
  detected: boolean;
}

export interface WatermarkRemovalResult {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  contentRect: PortalContentBounds;
  method: 'periodic-template' | 'adaptive-fallback' | 'passthrough';
  beforeRatio: number;
  afterRatio: number;
  period: WatermarkPeriodResult | null;
  removedHeader: boolean;
  removedFooter: boolean;
}

function lumAtRgba(rgba: Uint8ClampedArray, idx: number): number {
  return 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
}

function insertionSort(arr: number[]): void {
  for (let i = 1; i < arr.length; i++) {
    const v = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > v) {
      arr[j + 1] = arr[j];
      j--;
    }
    arr[j + 1] = v;
  }
}

function quantileFromSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = Math.max(0, Math.min(sorted.length - 1, q * (sorted.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Estimates background paper luminance from the upper-85th percentile of sampled pixels.
 */
function estimatePaperLuminance(gray: Uint8Array): number {
  const samples: number[] = [];
  const step = Math.max(1, Math.floor(gray.length / 6000));
  for (let i = 0; i < gray.length; i += step) {
    samples.push(gray[i]);
  }
  samples.sort((a, b) => a - b);
  return Math.max(160, Math.min(255, quantileFromSorted(samples, 0.85)));
}

/**
 * Detects solid colored/dark exam-portal top headers (often holding student name/ID/timer),
 * thin palette/toolbar strips directly underneath, and bottom footer bands.
 * Returns safe content bounds excluding those sensitive chrome strips.
 */
export function detectExamPortalContentBounds(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): PortalContentBounds {
  const full: PortalContentBounds = {
    sx: 0,
    sy: 0,
    sw: width,
    sh: height,
    removedHeader: false,
    removedFooter: false,
  };
  if (width < 160 || height < 120 || rgba.length < width * height * 4) {
    return full;
  }

  const colStart = Math.floor(width * 0.04);
  const colEnd = Math.ceil(width * 0.96);
  const colStep = Math.max(1, Math.floor((colEnd - colStart) / 160));

  const rowStats = (y: number) => {
    const rowOff = y * width * 4;
    let lumSum = 0;
    let satSum = 0;
    let paperCount = 0;
    let darkCount = 0;
    let count = 0;
    for (let x = colStart; x < colEnd; x += colStep) {
      const idx = rowOff + x * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      lumSum += lum;
      satSum += sat;
      if (lum >= 225 && sat <= 24) paperCount++;
      if (lum < 120) darkCount++;
      count++;
    }
    if (count === 0) {
      return { meanLum: 255, meanSat: 0, paperRatio: 1, darkRatio: 0 };
    }
    return {
      meanLum: lumSum / count,
      meanSat: satSum / count,
      paperRatio: paperCount / count,
      darkRatio: darkCount / count,
    };
  };

  // 1) Top banner detection (solid red/blue/dark exam portal headers)
  const maxHeaderScan = Math.floor(height * 0.22);
  let headerEnd = 0;
  let bannerRows = 0;
  for (let y = 0; y < maxHeaderScan; y++) {
    const st = rowStats(y);
    const isBannerRow = st.meanSat >= 28 || st.meanLum < 185 || st.paperRatio < 0.55;
    if (isBannerRow) {
      bannerRows++;
      headerEnd = y + 1;
    } else if (bannerRows >= 12) {
      break;
    } else {
      if (y > 6 && bannerRows === 0) break;
    }
  }

  let topY = 0;
  let removedHeader = false;
  if (bannerRows >= Math.max(16, Math.floor(height * 0.03))) {
    removedHeader = true;
    topY = headerEnd;

    // Detect an optional secondary question-palette toolbar strip directly under the banner
    // (common in Mettl/CUCET portals: white bar containing dropdown + < 1 2 3 4 5 > + Previous/Next).
    const maxToolbarScan = Math.min(Math.floor(height * 0.28), topY + Math.floor(height * 0.11));
    let sawToolbarText = false;
    let toolbarEnd = topY;
    let dividerY = -1;

    for (let y = topY + 6; y < maxToolbarScan; y++) {
      const st = rowStats(y);
      if (st.darkRatio >= 0.025) {
        sawToolbarText = true;
      }
      // Detect bottom border rule of the toolbar (either crisp solid line OR faint gray rule
      // right below a low-text gap after toolbar buttons).
      const isStrongRule =
        st.paperRatio < 0.45 && st.meanLum >= 160 && st.meanLum <= 242 && st.darkRatio < 0.15;
      const isSubtleToolbarRule =
        sawToolbarText &&
        y >= topY + Math.floor(height * 0.045) &&
        st.paperRatio < 0.96 &&
        st.meanLum >= 220 &&
        st.meanLum <= 246 &&
        st.darkRatio <= 0.012;
      if (sawToolbarText && (isStrongRule || isSubtleToolbarRule)) {
        dividerY = y;
        toolbarEnd = y + 2;
      } else if (dividerY > 0 && y > dividerY + 6) {
        break;
      }
    }

    if (dividerY > topY + Math.floor(height * 0.03)) {
      topY = Math.min(maxToolbarScan, toolbarEnd + 2);
    }
  }

  // 2) Bottom footer detection (contact numbers, copyright, icons, tinted/light-gray strip)
  const minFooterScan = Math.max(topY + Math.floor(height * 0.45), Math.floor(height * 0.84));
  let bottomY = height;
  let removedFooter = false;

  // Check if bottom 16% has a solid/tinted/light-gray strip
  let footerStripEnd = -1;
  for (let y = height - 1; y >= minFooterScan; y--) {
    const st = rowStats(y);
    const isFooterBand =
      st.meanSat >= 24 ||
      st.meanLum < 200 ||
      st.paperRatio < 0.72 ||
      (st.meanLum >= 200 && st.meanLum <= 244 && st.darkRatio < 0.05);
    if (isFooterBand) {
      footerStripEnd = y;
    } else if (footerStripEnd !== -1 && footerStripEnd - y >= 2) {
      break;
    }
  }

  if (footerStripEnd !== -1 && height - footerStripEnd >= Math.max(10, Math.floor(height * 0.02))) {
    let cutY = footerStripEnd;
    for (let y = footerStripEnd - 1; y >= Math.max(minFooterScan, footerStripEnd - 44); y--) {
      const st = rowStats(y);
      const isRule = st.paperRatio < 0.4 && st.meanLum >= 175 && st.meanLum <= 242;
      if (isRule) {
        cutY = y;
        break;
      }
      if (st.darkRatio > 0.015 || st.meanSat >= 20) {
        cutY = y;
      }
    }
    bottomY = Math.max(topY + 80, cutY - 2);
    removedFooter = true;
  } else {
    // Light-background footer text (like "Mettl Online Assessment ... +91 ...")
    const rowDarkOrMid = (y: number) => {
      const rowOff = y * width * 4;
      let ink = 0;
      let count = 0;
      for (let x = colStart; x < colEnd; x += colStep) {
        const idx = rowOff + x * 4;
        const lum = lumAtRgba(rgba, idx);
        const sat =
          Math.max(rgba[idx], rgba[idx + 1], rgba[idx + 2]) -
          Math.min(rgba[idx], rgba[idx + 1], rgba[idx + 2]);
        if (lum < 170 || sat > 38) ink++;
        count++;
      }
      return count > 0 ? ink / count : 0;
    };

    let footerTopCandidate = -1;
    let sawFooterText = false;
    let whiteGapRows = 0;
    for (let y = height - 4; y >= minFooterScan; y--) {
      const ratio = rowDarkOrMid(y);
      const st = rowStats(y);
      const isRule = st.paperRatio < 0.35 && st.meanLum >= 175 && st.meanLum <= 243;
      if (isRule && sawFooterText) {
        footerTopCandidate = y;
        break;
      }
      if (ratio >= 0.012 || st.meanSat >= 18) {
        sawFooterText = true;
        footerTopCandidate = y;
        whiteGapRows = 0;
      } else if (sawFooterText) {
        whiteGapRows++;
        if (whiteGapRows >= 20) {
          break;
        }
      }
    }
    if (sawFooterText && footerTopCandidate > topY + Math.floor(height * 0.5)) {
      const footerH = height - footerTopCandidate;
      if (footerH >= 12 && footerH <= height * 0.16) {
        bottomY = Math.max(topY + 80, footerTopCandidate - 4);
        removedFooter = true;
      }
    }
  }

  if (bottomY - topY < height * 0.58) {
    return full;
  }

  return {
    sx: 0,
    sy: topY,
    sw: width,
    sh: bottomY - topY,
    removedHeader,
    removedFooter,
  };
}

/**
 * Coarse-to-fine normalized cross-correlation period detector for repeating
 * tiled text/code watermarks. Avoids 2x harmonics by selecting the first strong
 * local peak >= 72% of the maximum correlation.
 */
export function detectWatermarkPeriod(
  gray: Uint8Array,
  width: number,
  height: number,
  paperLum?: number
): WatermarkPeriodResult {
  const empty: WatermarkPeriodResult = {
    dx: 0,
    dy: 0,
    corrX: 0,
    corrY: 0,
    detected: false,
  };
  if (width < 220 || height < 140 || gray.length < width * height) {
    return empty;
  }

  const pLum = paperLum ?? estimatePaperLuminance(gray);

  const dw = Math.floor(width / 2);
  const dh = Math.floor(height / 2);
  const ds = new Float32Array(dw * dh);
  let meanAll = 0;
  for (let y = 0; y < dh; y++) {
    const sy0 = y * 2 * width;
    for (let x = 0; x < dw; x++) {
      const lum =
        (gray[sy0 + x * 2] +
          gray[sy0 + x * 2 + 1] +
          gray[sy0 + width + x * 2] +
          gray[sy0 + width + x * 2 + 1]) *
        0.25;
      const d = Math.max(0, Math.min(95, pLum - lum));
      ds[y * dw + x] = d;
      meanAll += d;
    }
  }
  meanAll /= Math.max(1, ds.length);

  const yStart = Math.floor(dh * 0.25);
  const yEnd = Math.floor(dh * 0.96);
  const xStart = Math.floor(dw * 0.04);
  const xEnd = Math.floor(dw * 0.96);

  const autocorrX = (lag: number): number => {
    let num = 0;
    let denA = 0;
    let denB = 0;
    const xLimit = xEnd - lag;
    if (xLimit <= xStart + 20) return 0;
    for (let y = yStart; y < yEnd; y += 2) {
      const off = y * dw;
      for (let x = xStart; x < xLimit; x += 2) {
        const a = ds[off + x] - meanAll;
        const b = ds[off + x + lag] - meanAll;
        num += a * b;
        denA += a * a;
        denB += b * b;
      }
    }
    const den = Math.sqrt(denA * denB);
    return den > 1e-6 ? num / den : 0;
  };

  const autocorrY = (lag: number): number => {
    let num = 0;
    let denA = 0;
    let denB = 0;
    const yLimit = yEnd - lag;
    if (yLimit <= yStart + 16) return 0;
    for (let y = yStart; y < yLimit; y += 2) {
      const offA = y * dw;
      const offB = (y + lag) * dw;
      for (let x = xStart; x < xEnd; x += 2) {
        const a = ds[offA + x] - meanAll;
        const b = ds[offB + x] - meanAll;
        num += a * b;
        denA += a * a;
        denB += b * b;
      }
    }
    const den = Math.sqrt(denA * denB);
    return den > 1e-6 ? num / den : 0;
  };

  const pickFirstStrongPeak = (vals: number[], minLag: number): { lag: number; corr: number } => {
    let maxCorr = -1;
    let maxLag = 0;
    for (let i = 0; i < vals.length; i++) {
      if (vals[i] > maxCorr) {
        maxCorr = vals[i];
        maxLag = minLag + i;
      }
    }
    if (maxCorr < 0.25) return { lag: 0, corr: Math.max(0, maxCorr) };

    const thresh = maxCorr * 0.72;
    for (let i = 2; i < vals.length - 2; i++) {
      const v = vals[i];
      if (
        v >= thresh &&
        v >= vals[i - 1] &&
        v >= vals[i + 1] &&
        v >= vals[i - 2] &&
        v >= vals[i + 2]
      ) {
        return { lag: minLag + i, corr: v };
      }
    }
    return { lag: maxLag, corr: maxCorr };
  };

  const minLagX = 18;
  const maxLagX = Math.min(Math.floor(dw * 0.38), 140);
  const minLagY = 12;
  const maxLagY = Math.min(Math.floor(dh * 0.45), 110);

  const valsX: number[] = [];
  for (let lag = minLagX; lag <= maxLagX; lag++) {
    valsX.push(autocorrX(lag));
  }
  const valsY: number[] = [];
  for (let lag = minLagY; lag <= maxLagY; lag++) {
    valsY.push(autocorrY(lag));
  }

  const peakX = pickFirstStrongPeak(valsX, minLagX);
  const peakY = pickFirstStrongPeak(valsY, minLagY);

  if (peakX.lag === 0 || peakY.lag === 0 || peakX.corr < 0.28 || peakY.corr < 0.24) {
    return {
      dx: peakX.lag * 2,
      dy: peakY.lag * 2,
      corrX: Number(peakX.corr.toFixed(3)),
      corrY: Number(peakY.corr.toFixed(3)),
      detected: false,
    };
  }

  const fyStart = Math.floor(height * 0.28);
  const fyEnd = Math.floor(height * 0.94);
  const fxStart = Math.floor(width * 0.04);
  const fxEnd = Math.floor(width * 0.96);

  const fullDark = (x: number, y: number) => Math.max(0, Math.min(95, pLum - gray[y * width + x]));

  const refineAxis = (coarse: number, isX: boolean): { lag: number; corr: number } => {
    let bestLag = coarse;
    let bestCorr = -1;
    for (let lag = Math.max(20, coarse - 2); lag <= coarse + 2; lag++) {
      let num = 0;
      let denA = 0;
      let denB = 0;
      const xLim = isX ? fxEnd - lag : fxEnd;
      const yLim = isX ? fyEnd : fyEnd - lag;
      for (let y = fyStart; y < yLim; y += 2) {
        for (let x = fxStart; x < xLim; x += 2) {
          const a = fullDark(x, y) - meanAll;
          const b = isX ? fullDark(x + lag, y) - meanAll : fullDark(x, y + lag) - meanAll;
          num += a * b;
          denA += a * a;
          denB += b * b;
        }
      }
      const den = Math.sqrt(denA * denB);
      const c = den > 1e-6 ? num / den : 0;
      if (c > bestCorr) {
        bestCorr = c;
        bestLag = lag;
      }
    }
    return { lag: bestLag, corr: bestCorr };
  };

  const refX = refineAxis(peakX.lag * 2, true);
  const refY = refineAxis(peakY.lag * 2, false);
  const detected = refX.corr >= 0.30 && refY.corr >= 0.26;

  return {
    dx: refX.lag,
    dy: refY.lag,
    corrX: Number(refX.corr.toFixed(3)),
    corrY: Number(refY.corr.toFixed(3)),
    detected,
  };
}

/**
 * Stage 1: Periodic median-template subtraction with per-tile shift alignment,
 * per-tile asymmetric opacity estimation (solves dark-left / light-right stamps),
 * 1px dilated fringe masking, foreground overlap bridge protection, and dust speck cleanup.
 */
function runPeriodicTemplateRemoval(
  rgba: Uint8ClampedArray,
  gray: Uint8Array,
  width: number,
  height: number,
  period: WatermarkPeriodResult,
  paperLum: number
): boolean {
  const dx = period.dx;
  const dy = period.dy;
  if (dx < 24 || dy < 16) return false;

  const cols = Math.floor(width / dx);
  const rows = Math.floor(height / dy);
  if (cols < 3 || rows < 2) return false;

  const totalTiles = cols * rows;
  const tilePixels = dx * dy;

  const darkMap = new Float32Array(width * height);
  for (let i = 0; i < darkMap.length; i++) {
    const d = paperLum - gray[i];
    darkMap[i] = d > 0 ? d : 0;
  }

  const tileInfo: Array<{
    tc: number;
    tr: number;
    ox: number;
    oy: number;
    scale: number;
    blackRatio: number;
  }> = [];

  for (let tr = 0; tr < rows; tr++) {
    for (let tc = 0; tc < cols; tc++) {
      const ox = tc * dx;
      const oy = tr * dy;
      const vals: number[] = [];
      let blackCount = 0;
      let total = 0;
      for (let ty = 0; ty < dy; ty += 2) {
        const rowOff = (oy + ty) * width + ox;
        for (let tx = 0; tx < dx; tx += 2) {
          const d = darkMap[rowOff + tx];
          vals.push(d);
          if (d > paperLum * 0.65) blackCount++;
          total++;
        }
      }
      vals.sort((a, b) => a - b);
      const p95 = quantileFromSorted(vals, 0.95);
      tileInfo.push({
        tc,
        tr,
        ox,
        oy,
        scale: Math.max(12, p95),
        blackRatio: blackCount / Math.max(1, total),
      });
    }
  }

  const cleanTiles = tileInfo.filter(
    (t) => t.scale >= 18 && t.blackRatio <= 0.025 && t.tr >= Math.floor(rows * 0.35)
  );
  const seedPool =
    cleanTiles.length >= 4
      ? cleanTiles
      : tileInfo.filter((t) => t.scale >= 15 && t.blackRatio <= 0.04);
  if (seedPool.length < 4) return false;

  const template = new Float32Array(tilePixels);
  const buf: number[] = [];
  for (let ty = 0; ty < dy; ty++) {
    for (let tx = 0; tx < dx; tx++) {
      buf.length = 0;
      for (let s = 0; s < seedPool.length; s++) {
        const t = seedPool[s];
        const px = t.ox + tx;
        const py = t.oy + ty;
        if (px < width && py < height) {
          buf.push(Math.min(1.5, darkMap[py * width + px] / t.scale));
        }
      }
      insertionSort(buf);
      template[ty * dx + tx] = quantileFromSorted(buf, 0.5);
    }
  }

  // Compute shift alignment for every tile (handles sub-pixel rounding drift over wide frames).
  // Edge tiles (tc=0/cols-1, tr=0/rows-1) get ±3px search; interior tiles get ±2px.
  const shiftX = new Int8Array(totalTiles);
  const shiftY = new Int8Array(totalTiles);

  const alignTile = (tileIdx: number, ox: number, oy: number, isEdge: boolean) => {
    const rad = isEdge ? 3 : 2;
    let bestDx = 0;
    let bestDy = 0;
    let bestScore = -1e12;
    for (let sy = -rad; sy <= rad; sy++) {
      for (let sx = -rad; sx <= rad; sx++) {
        let dot = 0;
        let den = 0;
        for (let ty = 0; ty < dy; ty += 2) {
          const py = oy + ty + sy;
          if (py < 0 || py >= height) continue;
          const tRow = ty * dx;
          const iRow = py * width;
          for (let tx = 0; tx < dx; tx += 2) {
            const px = ox + tx + sx;
            if (px < 0 || px >= width) continue;
            const tv = template[tRow + tx];
            if (tv < 0.05) continue;
            const dv = Math.min(130, darkMap[iRow + px]);
            dot += dv * tv;
            den += dv * dv;
          }
        }
        const score = den > 1e-3 ? dot / Math.sqrt(den) : -1;
        if (score > bestScore) {
          bestScore = score;
          bestDx = sx;
          bestDy = sy;
        }
      }
    }
    shiftX[tileIdx] = bestDx;
    shiftY[tileIdx] = bestDy;
  };

  for (let i = 0; i < tileInfo.length; i++) {
    const t = tileInfo[i];
    const isEdge = t.tc === 0 || t.tc === cols - 1 || t.tr === 0 || t.tr === rows - 1;
    alignTile(i, t.ox, t.oy, isEdge);
  }

  // Border tiles often overlap floating side arrows, borders, or partial stamps that skew
  // tile-local shift alignment. Keep edge tiles locked to their immediate interior neighbor's
  // shift so edge watermarks erase identically to the interior.
  for (let tr = 0; tr < rows; tr++) {
    for (let tc = 0; tc < cols; tc++) {
      const i = tr * cols + tc;
      if (tc === 0 && cols >= 2) {
        const ref = tr * cols + 1;
        if (Math.abs(shiftX[i] - shiftX[ref]) > 0 || Math.abs(shiftY[i] - shiftY[ref]) > 0) {
          shiftX[i] = shiftX[ref];
          shiftY[i] = shiftY[ref];
        }
      } else if (tc === cols - 1 && cols >= 2) {
        const ref = tr * cols + (cols - 2);
        if (Math.abs(shiftX[i] - shiftX[ref]) > 0 || Math.abs(shiftY[i] - shiftY[ref]) > 0) {
          shiftX[i] = shiftX[ref];
          shiftY[i] = shiftY[ref];
        }
      }
    }
  }
  for (let tr = 0; tr < rows; tr++) {
    if (tr !== 0 && tr !== rows - 1) continue;
    if (rows < 2) break;
    const refRow = tr === 0 ? 1 : rows - 2;
    for (let tc = 0; tc < cols; tc++) {
      const i = tr * cols + tc;
      const ref = refRow * cols + tc;
      if (Math.abs(shiftX[i] - shiftX[ref]) > 1 || Math.abs(shiftY[i] - shiftY[ref]) > 1) {
        shiftX[i] = shiftX[ref];
        shiftY[i] = shiftY[ref];
      }
    }
  }

  // Recompute refined unit template using aligned tiles (strictly 50th percentile median)
  const refinedTemplate = new Float32Array(tilePixels);
  for (let ty = 0; ty < dy; ty++) {
    for (let tx = 0; tx < dx; tx++) {
      buf.length = 0;
      for (let i = 0; i < tileInfo.length; i++) {
        const t = tileInfo[i];
        if (t.blackRatio > 0.06 || t.scale < 14) continue;
        const px = t.ox + tx + shiftX[i];
        const py = t.oy + ty + shiftY[i];
        if (px >= 0 && px < width && py >= 0 && py < height) {
          buf.push(Math.min(1.5, darkMap[py * width + px] / t.scale));
        }
      }
      insertionSort(buf);
      const med = quantileFromSorted(buf, 0.5);
      refinedTemplate[ty * dx + tx] = med >= 0.04 ? Math.min(1.0, med) : 0;
    }
  }

  let activeTmplCount = 0;
  const activeIndices: number[] = [];
  for (let p = 0; p < tilePixels; p++) {
    if (refinedTemplate[p] >= 0.14) activeTmplCount++;
    if (refinedTemplate[p] >= 0.30) activeIndices.push(p);
  }
  const activeRatio = activeTmplCount / tilePixels;
  if (activeRatio < 0.02 || activeRatio > 0.58 || activeIndices.length < 15) {
    return false;
  }

  const fringeMask = new Uint8Array(tilePixels);
  const coreMask = new Uint8Array(tilePixels);
  for (let ty = 0; ty < dy; ty++) {
    for (let tx = 0; tx < dx; tx++) {
      const p = ty * dx + tx;
      if (refinedTemplate[p] >= 0.07) {
        coreMask[p] = 1;
        for (let oy = -1; oy <= 1; oy++) {
          const ny = ty + oy;
          if (ny < 0 || ny >= dy) continue;
          for (let ox = -1; ox <= 1; ox++) {
            const nx = tx + ox;
            if (nx < 0 || nx >= dx) continue;
            fringeMask[ny * dx + nx] = 1;
          }
        }
      }
    }
  }

  const tileOpacity = new Float32Array(totalTiles);
  for (let i = 0; i < tileInfo.length; i++) {
    const t = tileInfo[i];
    const sx = shiftX[i];
    const sy = shiftY[i];
    const ratios: number[] = [];
    for (let ai = 0; ai < activeIndices.length; ai += 2) {
      const p = activeIndices[ai];
      const ty = Math.floor(p / dx);
      const tx = p - ty * dx;
      const px = t.ox + tx + sx;
      const py = t.oy + ty + sy;
      if (px >= 0 && px < width && py >= 0 && py < height) {
        const d = darkMap[py * width + px];
        ratios.push(d / refinedTemplate[p]);
      }
    }
    ratios.sort((a, b) => a - b);
    const est = quantileFromSorted(ratios, 0.8);
    tileOpacity[i] = Math.max(12, Math.min(240, est));
  }

  // Edge columns often include blank/translucent carousel button margins that depress
  // tile-local opacity estimates; keep edge opacity at least as strong as its interior neighbor.
  for (let tr = 0; tr < rows; tr++) {
    if (cols >= 2) {
      const leftIdx = tr * cols;
      const leftRef = tr * cols + 1;
      if (tileOpacity[leftIdx] < tileOpacity[leftRef]) {
        tileOpacity[leftIdx] = tileOpacity[leftRef];
      }
      const rightIdx = tr * cols + (cols - 1);
      const rightRef = tr * cols + (cols - 2);
      if (tileOpacity[rightIdx] < tileOpacity[rightRef]) {
        tileOpacity[rightIdx] = tileOpacity[rightRef];
      }
    }
  }

  const sampleTmplAt = (
    px: number,
    py: number
  ): { tVal: number; inFringe: boolean; inCore: boolean; opacity: number } => {
    const tc = Math.min(cols - 1, Math.floor(px / dx));
    const tr = Math.min(rows - 1, Math.floor(py / dy));
    const i = tr * cols + tc;
    const t = tileInfo[i];
    let tx = (px - t.ox - shiftX[i]) % dx;
    if (tx < 0) tx += dx;
    let ty = (py - t.oy - shiftY[i]) % dy;
    if (ty < 0) ty += dy;
    const p = ty * dx + tx;
    return {
      tVal: refinedTemplate[p],
      inFringe: fringeMask[p] === 1,
      inCore: coreMask[p] === 1,
      opacity: tileOpacity[i],
    };
  };

  // Precompute foreground ink map for overlap bridge protection:
  // Seed ONLY from dark pixels OUTSIDE the watermark fringe mask so even ultra-dark
  // watermarks (lum ~55 on left side) are NEVER mistaken for real text. Real question text
  // extends outside the watermark mask and bridges smoothly across overlaps via 4-pass BFS.
  const fgProtected = new Uint8Array(width * height);
  const nonWmDarkThreshold = Math.max(60, paperLum - 95);

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      const g = gray[idx];
      if (g > nonWmDarkThreshold) continue;
      const info = sampleTmplAt(x, y);
      if (!info.inFringe) {
        fgProtected[idx] = 1;
      }
    }
  }

  // Also protect isolated ultra-black pixels (e.g. dot over "i") on light-watermark tiles
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      if (fgProtected[idx]) continue;
      const g = gray[idx];
      if (g > 85) continue;
      const info = sampleTmplAt(x, y);
      const predictedMinWmLum = paperLum - info.opacity;
      if (predictedMinWmLum >= 125 && g < predictedMinWmLum - 40) {
        fgProtected[idx] = 1;
      }
    }
  }

  const fgBridge = new Uint8Array(fgProtected);
  for (let pass = 0; pass < 4; pass++) {
    for (let y = 1; y < height - 1; y++) {
      const rowOff = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = rowOff + x;
        if (fgBridge[idx] || gray[idx] > 140) continue;
        if (
          fgProtected[idx - 1] ||
          fgProtected[idx + 1] ||
          fgProtected[idx - width] ||
          fgProtected[idx + width] ||
          fgProtected[idx - width - 1] ||
          fgProtected[idx - width + 1] ||
          fgProtected[idx + width - 1] ||
          fgProtected[idx + width + 1]
        ) {
          fgBridge[idx] = 1;
        }
      }
    }
    fgProtected.set(fgBridge);
  }

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const pIdx = rowOff + x;
      if (fgProtected[pIdx]) continue;

      const info = sampleTmplAt(x, y);
      if (!info.inFringe) continue;

      const rgbaIdx = pIdx * 4;
      const g = gray[pIdx];

      if (info.inCore) {
        rgba[rgbaIdx] = 255;
        rgba[rgbaIdx + 1] = 255;
        rgba[rgbaIdx + 2] = 255;
        gray[pIdx] = 255;
      } else {
        const predictedWmLum = paperLum - Math.max(0.18, info.tVal) * info.opacity;
        if (g >= Math.min(185, predictedWmLum - 20)) {
          rgba[rgbaIdx] = 255;
          rgba[rgbaIdx + 1] = 255;
          rgba[rgbaIdx + 2] = 255;
          gray[pIdx] = 255;
        } else {
          const lift = Math.min(255 - g, Math.round(info.opacity * 0.45));
          const ng = Math.min(255, g + lift);
          rgba[rgbaIdx] = Math.min(255, rgba[rgbaIdx] + lift);
          rgba[rgbaIdx + 1] = Math.min(255, rgba[rgbaIdx + 1] + lift);
          rgba[rgbaIdx + 2] = Math.min(255, rgba[rgbaIdx + 2] + lift);
          gray[pIdx] = ng;
        }
      }
    }
  }

  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * width;
    for (let x = 1; x < width - 1; x++) {
      const pIdx = rowOff + x;
      if (gray[pIdx] >= 242 || fgProtected[pIdx]) continue;
      let whiteNeighbors = 0;
      for (let oy = -1; oy <= 1; oy++) {
        const nRow = (y + oy) * width;
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          if (gray[nRow + x + ox] >= 240) whiteNeighbors++;
        }
      }
      if (whiteNeighbors >= 6) {
        const rgbaIdx = pIdx * 4;
        rgba[rgbaIdx] = 255;
        rgba[rgbaIdx + 1] = 255;
        rgba[rgbaIdx + 2] = 255;
        gray[pIdx] = 255;
      }
    }
  }

  for (let i = 0; i < width * height; i++) {
    const g = gray[i];
    const ri = i * 4;
    if (g >= 220) {
      rgba[ri] = 255;
      rgba[ri + 1] = 255;
      rgba[ri + 2] = 255;
    } else if (g >= 180) {
      const lifted = Math.min(255, Math.round(255 - (255 - g) * 0.5));
      rgba[ri] = lifted;
      rgba[ri + 1] = lifted;
      rgba[ri + 2] = lifted;
    } else if (g < 110) {
      const darken = Math.round((110 - g) * 0.35);
      rgba[ri] = Math.max(0, rgba[ri] - darken);
      rgba[ri + 1] = Math.max(0, rgba[ri + 1] - darken);
      rgba[ri + 2] = Math.max(0, rgba[ri + 2] - darken);
    }
  }

  return true;
}

/**
 * Stage 2: Integral-image adaptive illumination normalization & mid-gray stamp whitening
 * fallback for tilted, curved, or unevenly lit phone-camera photos where periodicity breaks.
 */
function runAdaptiveFallbackRemoval(
  rgba: Uint8ClampedArray,
  gray: Uint8Array,
  width: number,
  height: number
): void {
  const iw = width + 1;
  const integral = new Float64Array(iw * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const gOff = y * width;
    const iOff = (y + 1) * iw;
    const prevOff = y * iw;
    for (let x = 0; x < width; x++) {
      rowSum += gray[gOff + x];
      integral[iOff + x + 1] = integral[prevOff + x + 1] + rowSum;
    }
  }

  const radius = Math.max(12, Math.min(44, Math.round(Math.min(width, height) * 0.045)));
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    const gOff = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const area = (x1 - x0) * (y1 - y0);
      const sum =
        integral[y1 * iw + x1] -
        integral[y0 * iw + x1] -
        integral[y1 * iw + x0] +
        integral[y0 * iw + x0];
      const localBg = Math.max(40, sum / Math.max(1, area));
      const pIdx = gOff + x;
      const rel = gray[pIdx] / localBg;
      const ri = pIdx * 4;

      if (rel >= 0.72) {
        rgba[ri] = 255;
        rgba[ri + 1] = 255;
        rgba[ri + 2] = 255;
      } else if (rel <= 0.52) {
        const crisp = Math.max(0, Math.min(90, Math.round(rel * 115)));
        rgba[ri] = crisp;
        rgba[ri + 1] = crisp;
        rgba[ri + 2] = crisp;
      } else {
        const t = (rel - 0.52) / 0.2;
        const val = Math.round(90 + t * 165);
        rgba[ri] = val;
        rgba[ri + 1] = val;
        rgba[ri + 2] = val;
      }
    }
  }
}

/**
 * Strips repeating watermark stamps and exam-portal chrome strips locally in RGBA RAM.
 * Returns a fresh tightly cropped RGBA buffer (never mutating caller input) plus residual metrics.
 */
export function removeRepeatingWatermarkRgba(
  sourceRgba: Uint8ClampedArray,
  width: number,
  height: number,
  options?: {
    skipChromeCrop?: boolean;
  }
): WatermarkRemovalResult {
  const beforeCheck = detectRepeatingWatermarkNoise(sourceRgba, width, height);
  const contentRect: PortalContentBounds = options?.skipChromeCrop
    ? { sx: 0, sy: 0, sw: width, sh: height, removedHeader: false, removedFooter: false }
    : detectExamPortalContentBounds(sourceRgba, width, height);

  const cw = contentRect.sw;
  const ch = contentRect.sh;
  const out = new Uint8ClampedArray(cw * ch * 4);
  const gray = new Uint8Array(cw * ch);

  for (let y = 0; y < ch; y++) {
    const srcOff = ((contentRect.sy + y) * width + contentRect.sx) * 4;
    const dstOff = y * cw * 4;
    const gOff = y * cw;
    for (let x = 0; x < cw; x++) {
      const si = srcOff + x * 4;
      const di = dstOff + x * 4;
      const r = sourceRgba[si];
      const g = sourceRgba[si + 1];
      const b = sourceRgba[si + 2];
      out[di] = r;
      out[di + 1] = g;
      out[di + 2] = b;
      out[di + 3] = 255;
      gray[gOff + x] = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    }
  }

  const croppedBeforeCheck = detectRepeatingWatermarkNoise(out, cw, ch);
  const beforeRatio = Math.max(beforeCheck.watermarkCellRatio, croppedBeforeCheck.watermarkCellRatio);

  if (!beforeCheck.hasWatermark && !croppedBeforeCheck.hasWatermark) {
    return {
      rgba: out,
      width: cw,
      height: ch,
      contentRect,
      method: 'passthrough',
      beforeRatio: beforeCheck.watermarkCellRatio,
      afterRatio: croppedBeforeCheck.watermarkCellRatio,
      period: null,
      removedHeader: contentRect.removedHeader,
      removedFooter: contentRect.removedFooter,
    };
  }

  const paperLum = estimatePaperLuminance(gray);
  const period = detectWatermarkPeriod(gray, cw, ch, paperLum);
  let method: 'periodic-template' | 'adaptive-fallback' = 'adaptive-fallback';
  let periodicApplied = false;

  if (period.detected) {
    periodicApplied = runPeriodicTemplateRemoval(out, gray, cw, ch, period, paperLum);
    if (periodicApplied) {
      method = 'periodic-template';
    }
  }

  let afterCheck = detectRepeatingWatermarkNoise(out, cw, ch);

  if (!periodicApplied || afterCheck.watermarkCellRatio > 0.25) {
    runAdaptiveFallbackRemoval(out, gray, cw, ch);
    method = 'adaptive-fallback';
    afterCheck = detectRepeatingWatermarkNoise(out, cw, ch);
  }

  return {
    rgba: out,
    width: cw,
    height: ch,
    contentRect,
    method,
    beforeRatio,
    afterRatio: afterCheck.watermarkCellRatio,
    period,
    removedHeader: contentRect.removedHeader,
    removedFooter: contentRect.removedFooter,
  };
}

/**
 * Computes a tight bounding box around genuine dark text inside a cleaned RGBA buffer,
 * skipping outer floating side-arrow navigation buttons (outer 5.5% columns) so the
 * final image sent to Vision AI is ultra-compact (~14-24 KB) with zero excess margins.
 */
export function computeTightTextContentRect(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  baseRect?: SourceCropRect
): SourceCropRect {
  const bx = baseRect?.sx ?? 0;
  const by = baseRect?.sy ?? 0;
  const bw = baseRect?.sw ?? width;
  const bh = baseRect?.sh ?? height;

  const minXBound = bx + Math.floor(bw * 0.055);
  const maxXBound = bx + Math.ceil(bw * 0.945);
  const minYBound = by;
  const maxYBound = by + bh;

  const rowCounts = new Uint16Array(bh);
  const colCounts = new Uint16Array(bw);

  for (let y = minYBound; y < maxYBound; y++) {
    const ry = y - by;
    const rowOff = y * width * 4;
    for (let x = minXBound; x < maxXBound; x++) {
      const idx = rowOff + x * 4;
      const lum = lumAtRgba(rgba, idx);
      if (lum < 165) {
        rowCounts[ry]++;
        colCounts[x - bx]++;
      }
    }
  }

  const minRowInk = Math.max(3, Math.round(bw * 0.0025));
  const minColInk = Math.max(2, Math.round(bh * 0.004));

  let top = -1;
  let bottom = -1;
  for (let ry = 0; ry < bh; ry++) {
    if (rowCounts[ry] >= minRowInk) {
      if (top === -1) top = ry;
      bottom = ry;
    }
  }

  let left = -1;
  let right = -1;
  for (let rx = minXBound - bx; rx < maxXBound - bx; rx++) {
    if (colCounts[rx] >= minColInk) {
      if (left === -1) left = rx;
      right = rx;
    }
  }

  if (top === -1 || left === -1 || bottom - top < 24 || right - left < 60) {
    return { sx: bx, sy: by, sw: bw, sh: bh };
  }

  const padX = Math.round(Math.min(36, Math.max(20, bw * 0.025)));
  const padY = Math.round(Math.min(30, Math.max(18, bh * 0.045)));

  const sx = Math.max(bx, bx + left - padX);
  const sy = Math.max(by, by + top - padY);
  const ex = Math.min(bx + bw, bx + right + padX + 1);
  const ey = Math.min(by + bh, by + bottom + padY + 1);

  return {
    sx,
    sy,
    sw: Math.max(1, ex - sx),
    sh: Math.max(1, ey - sy),
  };
}

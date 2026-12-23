export interface DarkInkZoneSignature {
  /** Upper-band (Question # + pill number strip, y=0%..36%) dark-ink density grid (48x8). */
  headerCells: Uint8Array;
  /** Upper-band horizontal dark-ink row widths (14 rows). */
  headerRowProfile: Uint8Array;
  /** Middle question + options band (y=18%..84%) dark-ink density grid (24x16). */
  middleCells: Uint8Array;
  /** Middle zone horizontal dark-ink row widths (28 rows). */
  middleRowProfile: Uint8Array;
  /** Fraction (0..1) of middle zone pixels classified as high-contrast ink. */
  inkCoverage: number;
  /** Adaptive ink polarity detected ('light-bg' | 'dark-bg'). */
  polarity: 'light-bg' | 'dark-bg';
}

export interface DarkInkZoneDeltaResult {
  /** Combined multi-zone structural delta (0..1). */
  zoneDelta: number;
  /** Upper Question # + pill strip delta (0..1). */
  headerDelta: number;
  /** Middle text spatial block delta (0..1). */
  middleCellDelta: number;
  /** Middle text horizontal row ink-width profile delta (0..1). */
  rowWidthDelta: number;
}

const HEADER_COLS = 48;
const HEADER_ROWS = 8;
const HEADER_PROFILE_ROWS = 14;
const MIDDLE_COLS = 24;
const MIDDLE_ROWS = 16;
const MIDDLE_PROFILE_ROWS = 28;

function sampleInkGridAndRowProfile(
  inkMask: Uint8Array,
  w: number,
  yStartRatio: number,
  yEndRatio: number,
  h: number,
  gridCols: number,
  gridRows: number,
  profileRows: number
): { cells: Uint8Array; rowProfile: Uint8Array; totalInk: number; totalArea: number } {
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(h * yStartRatio)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil(h * yEndRatio)));
  const bandH = y1 - y0;

  const cells = new Uint8Array(gridCols * gridRows);
  const rowProfile = new Uint8Array(profileRows);

  const cellInk = new Uint32Array(gridCols * gridRows);
  const cellCount = new Uint32Array(gridCols * gridRows);

  let totalInk = 0;
  const totalArea = bandH * w;

  // Compute horizontal ink-width per vertical band using a 5px sliding sum max-pooled per band.
  // Because thin text lines (~3-5px tall) reach their full plateau inside each 5px window, mild
  // vertical phone tremor translates the plateau without halving peak ink across slice borders.
  const bandInkCounts = new Uint16Array(bandH);
  for (let y = y0; y < y1; y++) {
    const rOff = y * w;
    let rowInk = 0;
    for (let x = 0; x < w; x++) {
      if (inkMask[rOff + x] > 0) rowInk++;
    }
    bandInkCounts[y - y0] = rowInk;
  }

  for (let p = 0; p < profileRows; p++) {
    const py0 = Math.floor((p * bandH) / profileRows);
    const py1 = Math.max(py0 + 1, Math.floor(((p + 1) * bandH) / profileRows));
    let maxBoxWidth = 0;
    for (let cy = py0; cy < py1; cy++) {
      let winSum = 0;
      const wy0 = Math.max(0, cy - 2);
      const wy1 = Math.min(bandH - 1, cy + 2);
      for (let wy = wy0; wy <= wy1; wy++) {
        winSum += bandInkCounts[wy];
      }
      // Average active horizontal coverage across 4px canonical line thickness
      if (winSum > maxBoxWidth) maxBoxWidth = winSum;
    }
    const equivWidth = maxBoxWidth / (4 * Math.max(1, w));
    const scaledWidth = Math.round(equivWidth * 2.0 * 255);
    rowProfile[p] = scaledWidth > 255 ? 255 : scaledWidth;
  }

  for (let y = y0; y < y1; y++) {
    const gy = Math.min(gridRows - 1, Math.floor(((y - y0) * gridRows) / bandH));
    const rowOffset = y * w;
    for (let x = 0; x < w; x++) {
      const gx = Math.min(gridCols - 1, Math.floor((x * gridCols) / w));
      const cIdx = gy * gridCols + gx;
      const v = inkMask[rowOffset + x];
      cellInk[cIdx] += v;
      cellCount[cIdx] += 1;
      if (v > 0) totalInk += 1;
    }
  }

  for (let i = 0; i < cells.length; i++) {
    const cnt = cellCount[i];
    if (cnt === 0) continue;
    // Text strokes cover ~8%-35% of each spatial cell; scale by 5.5x to preserve width contrast
    const normalized = Math.round(((cellInk[i] / (cnt * 255)) * 5.5) * 255);
    cells[i] = normalized > 255 ? 255 : normalized;
  }

  return { cells, rowProfile, totalInk, totalArea };
}

/**
 * Extracts a compact, watermark-resistant Dark-Ink signature across the upper
 * Question-# / pill-bar zone and the middle Question + Options zone from a grayscale buffer
 * (ideally 384x288 for 4x sharper small-text preservation than 96x72 thumbnails).
 */
export function buildDarkInkZonesFromGrayscale(
  gray: Uint8Array,
  w: number,
  h: number
): DarkInkZoneSignature | null {
  if (!gray || w < 48 || h < 36 || gray.length < w * h) {
    return null;
  }

  const hist = new Uint32Array(64);
  const stride = w * h > 25_000 ? 2 : 1;
  let sampled = 0;
  for (let y = 0; y < h; y += stride) {
    const rowOffset = y * w;
    for (let x = 0; x < w; x += stride) {
      hist[gray[rowOffset + x] >> 2] += 1;
      sampled += 1;
    }
  }
  if (sampled === 0) return null;

  const findPercentile = (pct: number): number => {
    const target = Math.max(1, Math.round(sampled * pct));
    let acc = 0;
    for (let i = 0; i < 64; i++) {
      acc += hist[i];
      if (acc >= target) {
        return i * 4 + 2;
      }
    }
    return 252;
  };

  // Use extreme tails (0.5% / 99.5%) so sparse question text is still detected cleanly
  // even when 95%+ of the page is bright background or gray watermarks.
  const p05 = findPercentile(0.005);
  const p20 = findPercentile(0.20);
  const p50 = findPercentile(0.50);
  const p80 = findPercentile(0.80);
  const p995 = findPercentile(0.995);

  const inkMask = new Uint8Array(w * h);
  let polarity: 'light-bg' | 'dark-bg' = 'light-bg';

  if (p50 >= 112) {
    polarity = 'light-bg';
    const bgLum = p80;
    const inkLum = p05;
    const span = bgLum - inkLum;
    if (span >= 32) {
      // Threshold cuts off light-gray watermarks (typically 150-220) while keeping crisp dark text ink.
      const cutoff = Math.min(bgLum - 40, Math.round(inkLum + span * 0.36));
      if (cutoff > inkLum) {
        for (let i = 0; i < w * h; i++) {
          inkMask[i] = gray[i] <= cutoff ? 255 : 0;
        }
      }
    }
  } else {
    polarity = 'dark-bg';
    const bgLum = p20;
    const inkLum = p995;
    const span = inkLum - bgLum;
    if (span >= 32) {
      const cutoff = Math.max(bgLum + 40, Math.round(inkLum - span * 0.36));
      if (cutoff < inkLum) {
        for (let i = 0; i < w * h; i++) {
          inkMask[i] = gray[i] >= cutoff ? 255 : 0;
        }
      }
    }
  }

  // Band 1: High-sensitivity Question # & active pill strip band (y = 8%..36%, below portal nav chrome)
  const header = sampleInkGridAndRowProfile(
    inkMask,
    w,
    0.08,
    0.36,
    h,
    HEADER_COLS,
    HEADER_ROWS,
    HEADER_PROFILE_ROWS
  );

  // Band 2: Crisp 4x Middle Text + Options band (y = 18%..84%)
  const middle = sampleInkGridAndRowProfile(
    inkMask,
    w,
    0.18,
    0.84,
    h,
    MIDDLE_COLS,
    MIDDLE_ROWS,
    MIDDLE_PROFILE_ROWS
  );

  const inkCoverage = middle.totalArea > 0 ? middle.totalInk / middle.totalArea : 0;

  return {
    headerCells: header.cells,
    headerRowProfile: header.rowProfile,
    middleCells: middle.cells,
    middleRowProfile: middle.rowProfile,
    inkCoverage: Number.isFinite(inkCoverage) ? inkCoverage : 0,
    polarity,
  };
}

function smoothGrid3x3(cells: Uint8Array, cols: number, rows: number): Uint8Array {
  const out = new Uint8Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let acc = 0;
      let weight = 0;
      for (let ny = -1; ny <= 1; ny++) {
        const yy = y + ny;
        if (yy < 0 || yy >= rows) continue;
        const wy = ny === 0 ? 2 : 1;
        for (let nx = -1; nx <= 1; nx++) {
          const xx = x + nx;
          if (xx < 0 || xx >= cols) continue;
          const w = wy * (nx === 0 ? 2 : 1);
          acc += cells[yy * cols + xx] * w;
          weight += w;
        }
      }
      out[y * cols + x] = weight > 0 ? Math.round(acc / weight) : 0;
    }
  }
  return out;
}

function computeShiftTolerantInkGridDelta(
  rawACells: Uint8Array,
  rawBCells: Uint8Array,
  cols: number,
  rows: number,
  topRatio: number,
  minTopCount: number,
  noiseFloor: number = 20
): number {
  const len = Math.min(rawACells.length, rawBCells.length, cols * rows);
  if (len === 0) return 0;

  const aCells = smoothGrid3x3(rawACells, cols, rows);
  const bCells = smoothGrid3x3(rawBCells, cols, rows);

  const diffs: number[] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const idx = y * cols + x;
      const valA = aCells[idx];
      const valB = bCells[idx];

      // Compare each smoothed cell against 3x3 neighbor cells so mild hand shake doesn't trigger false change
      let minAB = 255;
      let minBA = 255;
      for (let ny = -1; ny <= 1; ny++) {
        const yy = y + ny;
        if (yy < 0 || yy >= rows) continue;
        for (let nx = -1; nx <= 1; nx++) {
          const xx = x + nx;
          if (xx < 0 || xx >= cols) continue;
          const nIdx = yy * cols + xx;
          const dAB = Math.abs(valA - bCells[nIdx]);
          if (dAB < minAB) minAB = dAB;
          const dBA = Math.abs(valB - aCells[nIdx]);
          if (dBA < minBA) minBA = dBA;
        }
      }

      const asymmetricDiff = Math.max(minAB, minBA);
      const adjusted = asymmetricDiff <= noiseFloor ? 0 : (asymmetricDiff - noiseFloor) / (255 - noiseFloor);
      diffs.push(adjusted);
    }
  }

  diffs.sort((x, y) => y - x);
  const topCount = Math.max(minTopCount, Math.ceil(diffs.length * topRatio));
  let sum = 0;
  for (let i = 0; i < Math.min(topCount, diffs.length); i++) {
    sum += diffs[i];
  }
  return Math.min(1, sum / Math.max(1, topCount));
}

function computeRowProfileDelta(
  rawARows: Uint8Array,
  rawBRows: Uint8Array,
  topRowCount: number
): number {
  const len = Math.min(rawARows.length, rawBRows.length);
  if (len === 0) return 0;

  const rowDiffs: number[] = [];
  for (let r = 0; r < len; r++) {
    const vA = rawARows[r];
    const vB = rawBRows[r];

    // Symmetric neighbor-envelope distance: if a stroke shifts smoothly between adjacent bands,
    // any intermediate height inside [loNeighbor, hiNeighbor] produces 0 distance while genuine width
    // changes extend outside the opposite envelope and score proportionally.
    let loA = 255;
    let hiA = 0;
    let loB = 255;
    let hiB = 0;
    for (let dr = -1; dr <= 1; dr++) {
      const rr = r + dr;
      if (rr < 0 || rr >= len) continue;
      if (rawARows[rr] < loA) loA = rawARows[rr];
      if (rawARows[rr] > hiA) hiA = rawARows[rr];
      if (rawBRows[rr] < loB) loB = rawBRows[rr];
      if (rawBRows[rr] > hiB) hiB = rawBRows[rr];
    }

    const dAB = vA < loB ? loB - vA : vA > hiB ? vA - hiB : 0;
    const dBA = vB < loA ? loA - vB : vB > hiA ? vB - hiA : 0;
    const diff = Math.max(dAB, dBA);
    const adjusted = diff <= 9 ? 0 : Math.min(1, (diff - 9) / 60);
    rowDiffs.push(adjusted);
  }

  rowDiffs.sort((x, y) => y - x);
  const count = Math.min(len, Math.max(2, topRowCount));
  let sum = 0;
  for (let i = 0; i < count; i++) {
    sum += rowDiffs[i];
  }
  return Math.min(1, sum / count);
}

/**
 * Compares two DarkInkZoneSignature snapshots across all active question bands:
 * - Upper Question-# / number-pill strip (high sensitivity, 8px horizontal precision)
 * - 4x sharper middle question + options cell grid
 * - Horizontal row ink-width profile (5px box-smoothed + neighbor-envelope invariant to tremor)
 */
export function computeDarkInkZoneDelta(
  a: DarkInkZoneSignature | null | undefined,
  b: DarkInkZoneSignature | null | undefined
): DarkInkZoneDeltaResult {
  if (!a || !b) {
    return {
      zoneDelta: 0,
      headerDelta: 0,
      middleCellDelta: 0,
      rowWidthDelta: 0,
    };
  }

  const headerGridDelta = computeShiftTolerantInkGridDelta(
    a.headerCells,
    b.headerCells,
    HEADER_COLS,
    HEADER_ROWS,
    0.015,
    6,
    14
  );
  const headerRowDelta = computeRowProfileDelta(a.headerRowProfile, b.headerRowProfile, 2);
  const headerDelta = Math.min(1, Math.max(headerGridDelta, headerRowDelta));

  const middleCellDelta = computeShiftTolerantInkGridDelta(
    a.middleCells,
    b.middleCells,
    MIDDLE_COLS,
    MIDDLE_ROWS,
    0.025,
    5,
    18
  );
  const rowWidthDelta = computeRowProfileDelta(a.middleRowProfile, b.middleRowProfile, 3);

  const zoneDelta = Math.min(
    1,
    Math.max(
      headerDelta * 0.96,
      middleCellDelta * 0.96,
      rowWidthDelta * 1.0,
      (headerDelta + rowWidthDelta) * 0.56
    )
  );

  return {
    zoneDelta: Number.isFinite(zoneDelta) ? zoneDelta : 0,
    headerDelta: Number.isFinite(headerDelta) ? headerDelta : 0,
    middleCellDelta: Number.isFinite(middleCellDelta) ? middleCellDelta : 0,
    rowWidthDelta: Number.isFinite(rowWidthDelta) ? rowWidthDelta : 0,
  };
}

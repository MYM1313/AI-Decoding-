import { createWorker, OEM, PSM, type Block, type Worker } from 'tesseract.js';
import type { OcrSpatialLine, ParsedMcqQuestion, ScanRegion } from '../../types/study';
import { parseMcqFromOcr } from '../../utils/mcqParser';
import { devLog, devWarn } from '../../utils/devLogger';
import {
  extractAndPreprocessFrame,
  isVideoElementReady,
  type PreparedCanvasFrame,
} from './frameProcessor';
import { preprocessRgbaForOcr, type AdaptiveEnhanceMetrics } from './scanGeometry';

export interface FrameCaptureResult {
  imageDataUrl?: string;
  width: number;
  height: number;
  blankFrame: boolean;
  metrics: AdaptiveEnhanceMetrics;
  ocrConfidence: number;
  rawText: string;
  parsed: ParsedMcqQuestion;
  ocrDurationMs: number;
}

const OCR_TIMEOUT_MS = 12000;
const OCR_PARAM_TIMEOUT_MS = 4000;
const OCR_TERMINATE_TIMEOUT_MS = 2500;

async function withOcrTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}

/**
 * Synchronously snapshots an HTMLCanvasElement into an immutable PNG data URL string
 * so tesseract.js bypasses async canvas.toBlob() + FileReader.readAsArrayBuffer()
 * (which throws unhandled rejections when a singleton canvas is cleared or null-blobbed).
 */
export function canvasToPngDataUrl(canvas: HTMLCanvasElement): string {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    throw new Error('Cannot encode zero-dimension OCR canvas.');
  }
  const dataUrl = canvas.toDataURL('image/png');
  const commaIdx = dataUrl.indexOf(',');
  if (!/^data:image\/png;base64,/i.test(dataUrl) || commaIdx === -1 || dataUrl.length <= commaIdx + 1) {
    throw new Error('Canvas did not produce a valid PNG image.');
  }
  return dataUrl;
}

/**
 * Reconstructs line text using Tesseract symbol metadata (preserving superscripts/subscripts)
 * and extracts normalized [0..1] bounding boxes per line for clutter & crop isolation.
 */
function extractMathAwareTextAndLines(
  blocks: Block[] | null | undefined,
  fallbackText: string,
  frameWidth: number,
  frameHeight: number
): { rawText: string; spatialLines: OcrSpatialLine[] } {
  if (!blocks || blocks.length === 0) {
    return { rawText: fallbackText, spatialLines: [] };
  }

  const wDenom = Math.max(1, frameWidth);
  const hDenom = Math.max(1, frameHeight);
  const columnSplitGapPx = wDenom * 0.12;
  const spatialLines: OcrSpatialLine[] = [];

  for (const block of blocks) {
    for (const para of block.paragraphs ?? []) {
      for (const line of para.lines ?? []) {
        const words = line.words ?? [];
        if (words.length === 0) continue;

        type WordChunk = {
          tokens: string[];
          x0: number;
          y0: number;
          x1: number;
          y1: number;
        };

        const chunks: WordChunk[] = [];
        let activeChunk: WordChunk | null = null;
        let prevX1 = -1;

        // Estimate normal inter-word spacing on this line so wide fill-in-the-blank
        // gaps (e.g. "exam ________ lower") become explicit "____" instead of vanishing.
        const normalGaps: number[] = [];
        const wordHeights: number[] = [];
        for (let gi = 0; gi < words.length; gi++) {
          const wb = words[gi].bbox;
          if (wb && wb.y1 > wb.y0) wordHeights.push(wb.y1 - wb.y0);
          if (gi > 0) {
            const prevWb = words[gi - 1].bbox;
            if (prevWb && wb) {
              const g = wb.x0 - prevWb.x1;
              if (g > 0 && g < wDenom * 0.04) normalGaps.push(g);
            }
          }
        }
        normalGaps.sort((a, b) => a - b);
        wordHeights.sort((a, b) => a - b);
        const medianGap = normalGaps.length > 0 ? normalGaps[Math.floor(normalGaps.length / 2)] : 0;
        const medianWordH = wordHeights.length > 0 ? wordHeights[Math.floor(wordHeights.length / 2)] : 12;
        const blankGapMinPx = Math.max(medianWordH * 2.2, medianGap * 4.5, wDenom * 0.025);

        for (let wIdx = 0; wIdx < words.length; wIdx++) {
          const word = words[wIdx];
          const symbols = word.symbols ?? [];
          let wordText = '';

          if (symbols.length === 0) {
            wordText = (word.text ?? '').trim();
          } else if (wIdx === 0 && /^(?:[A-Fa-f][).:\]]?|\d+[).]|Q\d+[.:]?)$/i.test((word.text ?? '').trim())) {
            // Keep leading question/option marker intact without noisy superscript symbols
            wordText = (word.text ?? '').trim();
          } else {
            let rebuilt = '';
            let mode: 'normal' | 'sup' | 'sub' = 'normal';
            for (const sym of symbols) {
              const ch = sym.text ?? '';
              if (!ch) continue;
              const nextMode: 'normal' | 'sup' | 'sub' = sym.is_superscript
                ? 'sup'
                : sym.is_subscript
                  ? 'sub'
                  : 'normal';
              if (nextMode === 'sup' && /^[0-9a-zA-Z+\-()]+$/.test(ch)) {
                rebuilt += mode !== 'sup' ? `^${ch}` : ch;
                mode = 'sup';
              } else if (nextMode === 'sub' && /^[0-9a-zA-Z+\-]+$/.test(ch)) {
                rebuilt += mode !== 'sub' ? `_${ch}` : ch;
                mode = 'sub';
              } else {
                rebuilt += ch;
                mode = 'normal';
              }
            }
            wordText = rebuilt.trim();
          }

          if (!wordText) continue;

          const wb = word.bbox ?? line.bbox;
          const wx0 = wb?.x0 ?? 0;
          const wy0 = wb?.y0 ?? line.bbox?.y0 ?? 0;
          const wx1 = wb?.x1 ?? wDenom;
          const wy1 = wb?.y1 ?? line.bbox?.y1 ?? hDenom;

          const isBareOptionBadge =
            activeChunk !== null &&
            activeChunk.tokens.length === 1 &&
            /^(?:[([]?[A-Fa-f][).:\]]?|[1-6][).:\]])$/.test(activeChunk.tokens[0]);

          const gapPx = prevX1 >= 0 ? wx0 - prevX1 : 0;
          const startsNewColumn =
            activeChunk !== null &&
            prevX1 >= 0 &&
            gapPx > (isBareOptionBadge ? wDenom * 0.28 : columnSplitGapPx);

          if (!activeChunk || startsNewColumn) {
            if (activeChunk) chunks.push(activeChunk);
            activeChunk = {
              tokens: [wordText],
              x0: wx0,
              y0: wy0,
              x1: wx1,
              y1: wy1,
            };
          } else {
            const activeTextSoFar = activeChunk.tokens.join(' ');
            const looksLikeBlankGap =
              activeChunk.tokens.length >= 2 &&
              gapPx >= blankGapMinPx &&
              gapPx < columnSplitGapPx &&
              !/^question\s+\d+$/i.test(activeTextSoFar) &&
              !/^(?:select\s+an\s+option|revisit\s+later|clear\s+response|saved:)/i.test(activeTextSoFar) &&
              !/^(?:revisit|clear|previous|next|saved|\+)/i.test(wordText) &&
              !/_{2,}/.test(activeChunk.tokens[activeChunk.tokens.length - 1] ?? '') &&
              !/_{2,}/.test(wordText);
            if (looksLikeBlankGap) {
              activeChunk.tokens.push('____');
            }
            activeChunk.tokens.push(wordText);
            activeChunk.x0 = Math.min(activeChunk.x0, wx0);
            activeChunk.y0 = Math.min(activeChunk.y0, wy0);
            activeChunk.x1 = Math.max(activeChunk.x1, wx1);
            activeChunk.y1 = Math.max(activeChunk.y1, wy1);
          }

          prevX1 = Math.max(prevX1, wx1);
        }

        if (activeChunk) chunks.push(activeChunk);

        for (const chunk of chunks) {
          const joined = chunk.tokens.join(' ').trim();
          if (!joined) continue;

          const normalizedBbox =
            chunk.x1 > chunk.x0 && chunk.y1 > chunk.y0
              ? {
                  x: Math.max(0, Math.min(1, chunk.x0 / wDenom)),
                  y: Math.max(0, Math.min(1, chunk.y0 / hDenom)),
                  width: Math.max(0.01, Math.min(1, (chunk.x1 - chunk.x0) / wDenom)),
                  height: Math.max(0.01, Math.min(1, (chunk.y1 - chunk.y0) / hDenom)),
                }
              : undefined;

          spatialLines.push({
            text: joined,
            bbox: normalizedBbox,
            confidence:
              typeof line.confidence === 'number' && Number.isFinite(line.confidence)
                ? Math.max(0, Math.min(1, line.confidence / 100))
                : undefined,
          });
        }
      }
    }
  }

  // Sort lines in deterministic row-by-row (top-to-bottom, left-to-right) reading order
  // so 2-column option grids read A, B, C, D instead of column-first A, C, B, D.
  const orderedLines: OcrSpatialLine[] = [...spatialLines];
  if (orderedLines.every((l) => Boolean(l.bbox))) {
    orderedLines.sort((a, b) => {
      const ay = a.bbox!.y + a.bbox!.height * 0.5;
      const by = b.bbox!.y + b.bbox!.height * 0.5;
      return ay - by;
    });
    const rowClustered: OcrSpatialLine[] = [];
    let rowBand: OcrSpatialLine[] = [];
    let bandSumY = 0;
    let bandMaxH = 0;

    const flushRowBand = () => {
      if (rowBand.length === 0) return;
      rowBand.sort((a, b) => a.bbox!.x - b.bbox!.x);
      rowClustered.push(...rowBand);
      rowBand = [];
      bandSumY = 0;
      bandMaxH = 0;
    };

    for (const item of orderedLines) {
      const b = item.bbox!;
      const cy = b.y + b.height * 0.5;
      if (rowBand.length === 0) {
        rowBand.push(item);
        bandSumY = cy;
        bandMaxH = b.height;
      } else {
        const bandAvgY = bandSumY / rowBand.length;
        const tol = Math.max(0.012, Math.min(bandMaxH, b.height) * 0.55);
        if (Math.abs(cy - bandAvgY) <= tol) {
          rowBand.push(item);
          bandSumY += cy;
          bandMaxH = Math.max(bandMaxH, b.height);
        } else {
          flushRowBand();
          rowBand.push(item);
          bandSumY = cy;
          bandMaxH = b.height;
        }
      }
    }
    flushRowBand();
    spatialLines.splice(0, spatialLines.length, ...rowClustered);
  }

  const reconstructed = spatialLines.map((l) => l.text).join('\n').trim();
  const useReconstructed =
    reconstructed.length >= Math.max(4, fallbackText.trim().length * 0.65);

  return {
    rawText: useReconstructed ? reconstructed : fallbackText,
    spatialLines: useReconstructed ? spatialLines : [],
  };
}

export interface SplitScreenPaneRects {
  leftRect: { left: number; top: number; width: number; height: number };
  rightRect: { left: number; top: number; width: number; height: number };
}

const SPLIT_SELECT_OPTION_RE = /(?:select|seiect|choose|pick)\s+(?:an\s+)?opti(?:o|0|c)n/i;
const SPLIT_CLEAR_RESPONSE_RE = /clear\s+respons[ec]/i;
const SPLIT_REVISIT_RE = /revisit\s+later/i;
const SPLIT_QUESTION_HDR_RE = /\bquestion\s+\d+\b/i;
const SPLIT_FOOTER_RE = /(?:mettl|online\s+assessment|country\s+code\s+while\s+dialing|contact\s+us|tact\s+us)/i;

/**
 * Detects split-screen online-assessment exam portals (e.g. Mettl / CUCET where
 * left pane holds "Question N" + stem and right pane holds "Select an option" +
 * unlabeled bordered radio-button option cards) and returns dynamic pixel rectangles
 * so each pane can be OCR'd with its optimal Tesseract page segmentation mode.
 */
export function detectSplitScreenPortalRects(
  spatialLines: OcrSpatialLine[],
  rawText: string,
  frameWidth: number,
  frameHeight: number,
  blocks?: Block[] | null,
  options?: { isTightCropped?: boolean }
): SplitScreenPaneRects | null {
  if (frameWidth < 400 || frameHeight < 180) return null;
  if (frameWidth / frameHeight < 1.15) return null;

  const hasSelect = SPLIT_SELECT_OPTION_RE.test(rawText);
  const hasClear = SPLIT_CLEAR_RESPONSE_RE.test(rawText);
  const hasRevisit = SPLIT_REVISIT_RE.test(rawText);
  const hasQuestionNum = SPLIT_QUESTION_HDR_RE.test(rawText);

  const signalCount =
    (hasSelect ? 1 : 0) +
    (hasClear ? 1 : 0) +
    (hasRevisit ? 1 : 0) +
    (hasQuestionNum ? 1 : 0);

  if (signalCount < 2 && !(hasSelect && frameWidth / frameHeight >= 1.3)) {
    return null;
  }

  // Locate EXACT word-level horizontal boundaries so rows like
  // "Question 4 ... Revisit Later   Select an option ... Clear Response"
  // always split right down the center gutter regardless of line merging.
  let selectWordX0: number | null = null;
  let revisitWordX1: number | null = null;
  let clearWordX1: number | null = null;
  let questionWordX0: number | null = null;
  const headerWordYs: number[] = [];

  if (blocks && blocks.length > 0) {
    for (const b of blocks) {
      for (const p of b.paragraphs ?? []) {
        for (const l of p.lines ?? []) {
          const words = l.words ?? [];
          for (let wi = 0; wi < words.length; wi++) {
            const wt = (words[wi].text ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
            const nextWt = (words[wi + 1]?.text ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
            const next2Wt = (words[wi + 2]?.text ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
            const wb = words[wi].bbox;
            if (!wb) continue;

            if (wt === 'question' && /^\d+$/.test(nextWt)) {
              const nx = wb.x0 / frameWidth;
              if (nx <= 0.35 && questionWordX0 === null) {
                questionWordX0 = nx;
                headerWordYs.push(wb.y0 / frameHeight);
              }
            } else if (wt === 'revisit' && nextWt.startsWith('lat')) {
              const endBox = words[wi + 1]?.bbox ?? wb;
              const nx1 = endBox.x1 / frameWidth;
              if (nx1 >= 0.28 && nx1 <= 0.65 && revisitWordX1 === null) {
                revisitWordX1 = nx1;
                headerWordYs.push(wb.y0 / frameHeight);
              }
            } else if (
              (wt === 'select' || wt === 'seiect' || wt === 'choose') &&
              (nextWt === 'an' || nextWt.startsWith('opti')) &&
              (nextWt.startsWith('opti') || next2Wt.startsWith('opti'))
            ) {
              const nx = wb.x0 / frameWidth;
              if (nx >= 0.34 && nx <= 0.78 && selectWordX0 === null) {
                selectWordX0 = nx;
                headerWordYs.push(wb.y0 / frameHeight);
              }
            } else if (wt === 'clear' && nextWt.startsWith('respons')) {
              const endBox = words[wi + 1]?.bbox ?? wb;
              const nx1 = endBox.x1 / frameWidth;
              if (nx1 >= 0.55 && nx1 <= 1 && clearWordX1 === null) {
                clearWordX1 = nx1;
                headerWordYs.push(wb.y0 / frameHeight);
              }
            }
          }
        }
      }
    }
  }

  const footerAnchor = spatialLines.find(
    (l) => l.bbox && l.bbox.y >= 0.72 && SPLIT_FOOTER_RE.test(l.text)
  );

  // Split X precisely at midpoint between end of "Revisit Later" and start of "Select an option"
  let splitNormX = 0.5;
  if (revisitWordX1 !== null && selectWordX0 !== null && selectWordX0 > revisitWordX1) {
    splitNormX = (revisitWordX1 + selectWordX0) * 0.5;
  } else if (selectWordX0 !== null) {
    splitNormX = selectWordX0 - 0.032;
  } else if (revisitWordX1 !== null) {
    splitNormX = revisitWordX1 + 0.032;
  }
  splitNormX = Math.max(0.38, Math.min(0.72, splitNormX));

  const isTightCropped = Boolean(options?.isTightCropped);
  const topNormY = isTightCropped
    ? 0
    : headerWordYs.length > 0
      ? Math.max(0, Math.min(...headerWordYs) - 0.035)
      : 0.14;
  const bottomNormY = isTightCropped
    ? 1
    : footerAnchor?.bbox
      ? Math.max(topNormY + 0.35, Math.min(0.98, footerAnchor.bbox.y - 0.015))
      : 0.90;

  const leftNormX = isTightCropped
    ? 0
    : questionWordX0 !== null
      ? Math.max(0, Math.min(0.22, questionWordX0 - 0.035))
      : 0.02;
  const rightNormX = isTightCropped
    ? 1
    : clearWordX1 !== null
      ? Math.max(splitNormX + 0.25, Math.min(1, clearWordX1 + 0.04))
      : 0.98;

  const left = Math.floor(leftNormX * frameWidth);
  const splitPx = Math.floor(splitNormX * frameWidth);
  const rightEndPx = Math.ceil(rightNormX * frameWidth);
  const top = Math.floor(topNormY * frameHeight);
  const bottom = Math.ceil(bottomNormY * frameHeight);

  const leftW = splitPx - left;
  const rightW = rightEndPx - splitPx;
  const paneH = bottom - top;

  if (leftW < 100 || rightW < 100 || paneH < 80) {
    return null;
  }

  return {
    leftRect: { left, top, width: leftW, height: paneH },
    rightRect: { left: splitPx, top, width: rightW, height: paneH },
  };
}

/**
 * Persistent local browser OCR pipeline using a single reused Tesseract.js
 * Web Worker and offscreen canvas preprocessing.
 */
export class LocalVisionPipeline {
  private worker: Worker | null = null;
  private initPromise: Promise<Worker> | null = null;
  private isRecognizing = false;
  private disposed = false;
  private recognitionCount = 0;
  private readonly recycleEveryScans = 100;

  get isReady(): boolean {
    return this.worker !== null && !this.disposed;
  }

  get busy(): boolean {
    return this.isRecognizing;
  }

  async initialize(): Promise<void> {
    this.disposed = false;
    if (this.worker) return;

    if (!this.initPromise) {
      const start = performance.now();
      devLog('ocr-init-start');
      this.initPromise = createWorker('eng', OEM.LSTM_ONLY, {
        errorHandler: (workerErr) => {
          devWarn('ocr-worker-error', {
            message: workerErr instanceof Error ? workerErr.message : String(workerErr),
          });
        },
      })
        .then(async (w) => {
          if (this.disposed) {
            await w.terminate().catch(() => undefined);
            throw new Error('OCR worker disposed during initialization.');
          }
          await w.setParameters({
            tessedit_pageseg_mode: PSM.AUTO,
            preserve_interword_spaces: '1',
            user_defined_dpi: '300',
          });
          this.worker = w;
          devLog('ocr-init-ready', { durationMs: Math.round(performance.now() - start) });
          return w;
        });
    }

    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      if (this.disposed) {
        return;
      }
      const message =
        err instanceof Error
          ? `Local OCR engine failed to load: ${err.message}`
          : 'Local OCR engine failed to initialize.';
      devWarn('ocr-init-failed', { message });
      throw new Error(message);
    }
  }

  async recognizeVideoFrame(
    video: HTMLVideoElement,
    options: {
      maxDimension: number;
      minConfidence: number;
      scanRegion?: ScanRegion;
      objectFit?: 'contain' | 'cover';
      digitalZoom?: number;
      includeSnapshotDataUrl?: boolean;
    }
  ): Promise<FrameCaptureResult | null> {
    if (this.isRecognizing || this.disposed) return null;
    if (!isVideoElementReady(video)) {
      return null;
    }

    const prepared = extractAndPreprocessFrame(video, video.videoWidth, video.videoHeight, {
      maxDimension: options.maxDimension,
      scanRegion: options.scanRegion,
      objectFit: options.objectFit,
      viewportWidth: video.clientWidth,
      viewportHeight: video.clientHeight,
      digitalZoom: options.digitalZoom,
      includeSnapshotDataUrl: options.includeSnapshotDataUrl,
    });

    return this.runOcrOnPreparedFrame(prepared, options.minConfidence);
  }

  async recognizeImageBlob(
    blob: Blob,
    options: {
      maxDimension: number;
      minConfidence: number;
      includeSnapshotDataUrl?: boolean;
    }
  ): Promise<FrameCaptureResult> {
    if (this.disposed) {
      throw new Error('OCR pipeline is not active.');
    }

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

      const prepared = extractAndPreprocessFrame(img, img.naturalWidth, img.naturalHeight, {
        maxDimension: options.maxDimension,
        includeSnapshotDataUrl: options.includeSnapshotDataUrl,
      });

      return await this.runOcrOnPreparedFrame(prepared, options.minConfidence);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  /**
   * Runs local OCR on an already de-watermarked, tightly cropped data URL with
   * generous pure-white border padding so edge glyphs ("has", "Question 4") never clip.
   */
  async recognizeCleanedDataUrl(
    dataUrl: string,
    minConfidence: number
  ): Promise<FrameCaptureResult> {
    if (this.disposed) {
      throw new Error('OCR pipeline is not active.');
    }

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode cleaned image for OCR.'));
      el.src = dataUrl;
    });

    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (natW <= 0 || natH <= 0) {
      throw new Error('Cleaned image has invalid dimensions.');
    }

    const pad = 20;
    const scale = natW < 900 ? Math.min(1.6, 1100 / Math.max(natW, natH)) : 1;
    const drawW = Math.max(1, Math.round(natW * scale));
    const drawH = Math.max(1, Math.round(natH * scale));
    const width = drawW + pad * 2;
    const height = drawH + pad * 2;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Canvas 2D context is unavailable for cleaned OCR.');
    }

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, natW, natH, pad, pad, drawW, drawH);

    const imageData = ctx.getImageData(0, 0, width, height);
    const metrics = preprocessRgbaForOcr(imageData.data, width, height);
    if (!metrics.isBlankFrame) {
      ctx.putImageData(imageData, 0, 0);
    }

    const prepared: PreparedCanvasFrame = {
      canvas,
      width,
      height,
      isBlankFrame: metrics.isBlankFrame,
      metrics,
      meanLuminance: metrics.meanLuminance,
      contrastStdDev: metrics.contrastStdDev,
    };

    try {
      return await this.runOcrOnPreparedFrame(prepared, minConfidence, true);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  private async runOcrOnPreparedFrame(
    prepared: PreparedCanvasFrame,
    minConfidence: number,
    isTightCropped = false
  ): Promise<FrameCaptureResult> {
    if (prepared.isBlankFrame || prepared.width <= 0 || prepared.height <= 0) {
      const emptyParsed = parseMcqFromOcr('', 0, minConfidence);
      return {
        imageDataUrl: prepared.snapshotDataUrl,
        width: prepared.width,
        height: prepared.height,
        blankFrame: true,
        metrics: prepared.metrics,
        ocrConfidence: 0,
        rawText: '',
        parsed: emptyParsed,
        ocrDurationMs: 0,
      };
    }

    this.isRecognizing = true;
    const start = performance.now();

    try {
      // Snapshot singleton ocrCanvas into an immutable PNG data URL synchronously BEFORE
      // any async await so cleanup/resize cannot break canvas.toBlob() / FileReader.
      const imageDataUrl = canvasToPngDataUrl(prepared.canvas);

      if (this.worker && this.recognitionCount >= this.recycleEveryScans) {
        this.recognitionCount = 0;
        await this.resetWorkerOnError();
      }
      await this.initialize();
      if (!this.worker || this.disposed) {
        throw new Error('Local OCR worker is unavailable.');
      }
      this.recognitionCount += 1;

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const recognizePromise = this.worker.recognize(
        imageDataUrl,
        {},
        { text: true, blocks: true }
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error('OCR recognition timed out.'));
        }, OCR_TIMEOUT_MS);
      });

      let result;
      try {
        result = await Promise.race([recognizePromise, timeoutPromise]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }

      let fallbackRaw = (result.data.text ?? '').trim();
      let { rawText, spatialLines } = extractMathAwareTextAndLines(
        result.data.blocks,
        fallbackRaw,
        prepared.width,
        prepared.height
      );
      let ocrConfidence = Math.max(0, Math.min(1, (result.data.confidence ?? 0) / 100));

      // Split-screen online-assessment portal detector (e.g. Mettl / CUCET):
      // Left pane has "Question N" + stem (and optional "Revisit Later");
      // Right pane has "Select an option" + "Clear Response" + unlabeled bordered radio cards.
      // Running PSM.AUTO on the left pane and PSM.SPARSE_TEXT on the right pane avoids
      // merging columns, drops radio-circle icon noise, and boosts accuracy to ~90%+.
      const splitLayout = detectSplitScreenPortalRects(
        spatialLines,
        rawText,
        prepared.width,
        prepared.height,
        result.data.blocks,
        { isTightCropped }
      );
      if (splitLayout && this.worker && !this.disposed) {
        try {
          const leftResult = await withOcrTimeout(
            this.worker.recognize(
              imageDataUrl,
              { rectangle: splitLayout.leftRect },
              { text: true, blocks: true }
            ),
            OCR_TIMEOUT_MS,
            'OCR split left-pane recognition timed out.'
          );
          await withOcrTimeout(
            this.worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT }),
            OCR_PARAM_TIMEOUT_MS,
            'OCR parameter switch timed out.'
          );
          const rightResult = await withOcrTimeout(
            this.worker.recognize(
              imageDataUrl,
              { rectangle: splitLayout.rightRect },
              { text: true, blocks: true }
            ),
            OCR_TIMEOUT_MS,
            'OCR split right-pane recognition timed out.'
          );

          const leftExtracted = extractMathAwareTextAndLines(
            leftResult.data.blocks,
            (leftResult.data.text ?? '').trim(),
            splitLayout.leftRect.width,
            splitLayout.leftRect.height
          );
          const rightExtracted = extractMathAwareTextAndLines(
            rightResult.data.blocks,
            (rightResult.data.text ?? '').trim(),
            splitLayout.rightRect.width,
            splitLayout.rightRect.height
          );

          // Remap pane-local bounding boxes back to full-frame normalized coordinates
          const remapPaneLines = (
            lines: OcrSpatialLine[],
            rect: { left: number; top: number; width: number; height: number }
          ): OcrSpatialLine[] =>
            lines.map((line) => ({
              ...line,
              bbox: line.bbox
                ? {
                    x: (rect.left + line.bbox.x * rect.width) / prepared.width,
                    y: (rect.top + line.bbox.y * rect.height) / prepared.height,
                    width: (line.bbox.width * rect.width) / prepared.width,
                    height: (line.bbox.height * rect.height) / prepared.height,
                  }
                : undefined,
            }));

          const leftText = leftExtracted.rawText.trim();
          const rightText = rightExtracted.rawText.trim();
          if (leftText.length >= 10 && rightText.length >= 4) {
            const leftLines = remapPaneLines(
              leftExtracted.spatialLines.length > 0
                ? leftExtracted.spatialLines
                : leftText.split(/\r?\n/).map((t) => ({ text: t.trim() })).filter((l) => l.text),
              splitLayout.leftRect
            );
            const rightLinesRaw = remapPaneLines(
              rightExtracted.spatialLines.length > 0
                ? rightExtracted.spatialLines
                : rightText.split(/\r?\n/).map((t) => ({ text: t.trim() })).filter((l) => l.text),
              splitLayout.rightRect
            );
            const hasSelectHeader = rightLinesRaw.some((l) =>
              /(?:select|seiect|choose|pick)\s+(?:an\s+)?opti(?:o|0|c)n/i.test(l.text)
            );
            const rightLines = hasSelectHeader
              ? rightLinesRaw
              : [{ text: 'Select an option' }, ...rightLinesRaw];

            // Keep left pane strictly BEFORE right pane (never row-cluster across the center gutter)
            spatialLines = [...leftLines, ...rightLines];
            rawText = spatialLines.map((l) => l.text).join('\n').trim();
            fallbackRaw = rawText;

            const leftConf = Math.max(0, Math.min(1, (leftResult.data.confidence ?? 0) / 100));
            const rightConf = Math.max(0, Math.min(1, (rightResult.data.confidence ?? 0) / 100));
            ocrConfidence = Number(((leftConf + rightConf) * 0.5).toFixed(2));
          }
        } catch (splitErr) {
          devWarn('ocr-split-pane-fallback', {
            message: splitErr instanceof Error ? splitErr.message : String(splitErr),
          });
        } finally {
          if (this.worker && !this.disposed) {
            await withOcrTimeout(
              this.worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO }),
              OCR_PARAM_TIMEOUT_MS,
              'OCR parameter restore timed out.'
            ).catch(() => undefined);
          }
        }
      }

      const parsed = parseMcqFromOcr(rawText, ocrConfidence, minConfidence, spatialLines);

      const ocrProvesLegible =
        parsed.isValidPracticeQuestion &&
        ocrConfidence >= 0.70 &&
        parsed.question.trim().length >= 12;

      if (ocrProvesLegible) {
        prepared.metrics.isBlurry = false;
      } else if (prepared.metrics.isBlurry && !parsed.uncertaintyReasons.some((r) => r.includes('blur'))) {
        parsed.uncertaintyReasons.push(
          'Slight frame blur detected; verify numbers and math symbols before submitting.'
        );
        parsed.isUncertain = true;
      }

      const ocrDurationMs = Math.round(performance.now() - start);

      devLog('ocr-complete', {
        durationMs: ocrDurationMs,
        charCount: rawText.length,
        ocrConfidence: Number(ocrConfidence.toFixed(2)),
        validQuestion: parsed.isValidPracticeQuestion,
        questionCount: parsed.completeQuestions?.length ?? 0,
        optionCount: parsed.options.length,
      });

      return {
        imageDataUrl: prepared.snapshotDataUrl,
        width: prepared.width,
        height: prepared.height,
        blankFrame: false,
        metrics: prepared.metrics,
        ocrConfidence,
        rawText,
        parsed,
        ocrDurationMs,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Local OCR recognition failed.';
      devWarn('ocr-error', { message: msg });
      // Reset potentially wedged worker so next scan recovers cleanly
      await this.resetWorkerOnError();
      throw err instanceof Error ? err : new Error(msg);
    } finally {
      this.isRecognizing = false;
    }
  }

  private async resetWorkerOnError(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.initPromise = null;
    if (w) {
      await withOcrTimeout(
        w.terminate(),
        OCR_TERMINATE_TIMEOUT_MS,
        'OCR worker terminate timed out.'
      ).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const w = this.worker;
    this.worker = null;
    this.initPromise = null;
    this.isRecognizing = false;
    if (w) {
      await withOcrTimeout(
        w.terminate(),
        OCR_TERMINATE_TIMEOUT_MS,
        'OCR worker dispose timed out.'
      ).catch(() => undefined);
    }
  }
}

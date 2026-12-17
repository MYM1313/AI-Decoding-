import { createWorker, OEM, PSM, type Block, type Worker } from 'tesseract.js';
import type { OcrSpatialLine, ParsedMcqQuestion, ScanRegion } from '../../types/study';
import { parseMcqFromOcr } from '../../utils/mcqParser';
import { devLog, devWarn } from '../../utils/devLogger';
import {
  extractAndPreprocessFrame,
  isVideoElementReady,
  type PreparedCanvasFrame,
} from './frameProcessor';
import type { AdaptiveEnhanceMetrics } from './scanGeometry';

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

          const startsNewColumn =
            activeChunk !== null &&
            prevX1 >= 0 &&
            wx0 - prevX1 > (isBareOptionBadge ? wDenom * 0.28 : columnSplitGapPx);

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
            tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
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

  private async runOcrOnPreparedFrame(
    prepared: PreparedCanvasFrame,
    minConfidence: number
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

      const fallbackRaw = (result.data.text ?? '').trim();
      const { rawText, spatialLines } = extractMathAwareTextAndLines(
        result.data.blocks,
        fallbackRaw,
        prepared.width,
        prepared.height
      );
      const ocrConfidence = Math.max(0, Math.min(1, (result.data.confidence ?? 0) / 100));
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
      await w.terminate().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const w = this.worker;
    this.worker = null;
    this.initPromise = null;
    this.isRecognizing = false;
    if (w) {
      await w.terminate().catch(() => undefined);
    }
  }
}

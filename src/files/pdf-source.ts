// Opens PDFs with PDF.js, shipped in vendor/pdfjs and loaded on first use.
// Each page is drawn to a canvas, and its own text (when it has a text layer)
// becomes words with boxes. Scanned pages have no text layer: the caller
// reads those with OCR. No scripts run, nothing is fetched from the network.

import type { PageWord } from './ocr-core.js';
import { wordsFromItems, type TextItemLike } from './pdf-words.js';

/** Pixels per PDF point: 108 dpi, sharp enough to read and to OCR a scan
 *  (which is upscaled again before reading), light enough for long files. */
export const PDF_SCALE = 1.5;
/** Pages read per file. The rest is reported, not silently dropped. */
export const MAX_PDF_PAGES = 30;

interface Viewport {
  width: number;
  height: number;
  transform: number[];
}
interface PdfPage {
  getViewport(p: { scale: number }): Viewport;
  render(p: { canvas: HTMLCanvasElement; viewport: Viewport; intent?: 'display' | 'print' }): { promise: Promise<void> };
  getTextContent(): Promise<{ items: (TextItemLike | { type: string })[] }>;
  cleanup(): void;
}
interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<PdfPage>;
}
/** The loading task owns the document's worker; destroying it frees both. */
interface PdfLoadingTask {
  promise: Promise<PdfDocument>;
  destroy(): Promise<void>;
}
interface PdfJs {
  getDocument(p: Record<string, unknown>): PdfLoadingTask;
  GlobalWorkerOptions: { workerSrc: string };
}

const url = (path: string): string => chrome.runtime.getURL(path);

let lib: Promise<PdfJs> | null = null;
function pdfjs(): Promise<PdfJs> {
  lib ??= (import(url('vendor/pdfjs/pdf.min.mjs')) as Promise<PdfJs>).then((m) => {
    m.GlobalWorkerOptions.workerSrc = url('vendor/pdfjs/pdf.worker.min.mjs');
    return m;
  });
  lib.catch(() => {
    lib = null;
  });
  return lib;
}

export interface RenderedPage {
  canvas: HTMLCanvasElement;
  /** Size of the page in PDF points. */
  pointWidth: number;
  pointHeight: number;
  /** The page's own words; empty for a scan. */
  words: PageWord[];
}

export interface OpenPdf {
  pageCount: number;
  /** Draw a page and list its words. `hidden`: the page is never on screen
   *  (the offscreen check), where PDF.js's animation-frame pacing never fires
   *  and a normal render would wait forever; the print path does not wait. */
  render(pageNumber: number, hidden?: boolean): Promise<RenderedPage>;
  /** A page's own words without drawing it (empty for a scan). */
  words(pageNumber: number): Promise<PageWord[]>;
  close(): void;
}

let measureCtx: OffscreenCanvasRenderingContext2D | null = null;
function measure(text: string, px: number): number {
  measureCtx ??= new OffscreenCanvas(1, 1).getContext('2d');
  if (!measureCtx) return text.length * px * 0.5;
  measureCtx.font = `${px}px sans-serif`;
  return measureCtx.measureText(text).width;
}

async function pageWords(page: PdfPage, viewport: Viewport): Promise<PageWord[]> {
  const content = await page.getTextContent();
  const items = content.items.filter((i): i is TextItemLike => typeof (i as TextItemLike).str === 'string');
  return wordsFromItems(items, viewport.transform, PDF_SCALE, measure);
}

/** Open a PDF. Rejects with Error('password') for a protected file. */
export async function openPdf(data: ArrayBuffer): Promise<OpenPdf> {
  const m = await pdfjs();
  let task: PdfLoadingTask | null = null;
  let doc: PdfDocument;
  try {
    task = m.getDocument({
      data: new Uint8Array(data),
      cMapUrl: url('vendor/pdfjs/cmaps/'),
      cMapPacked: true,
      wasmUrl: url('vendor/pdfjs/wasm/'),
      iccUrl: url('vendor/pdfjs/iccs/'),
      useSystemFonts: true,
      enableXfa: false,
      disableAutoFetch: true,
      disableStream: true,
    });
    doc = await task.promise;
  } catch (e) {
    void task?.destroy();
    if ((e as { name?: string })?.name === 'PasswordException') throw new Error('password');
    throw e;
  }
  const loading = task;
  return {
    pageCount: doc.numPages,
    async render(pageNumber: number, hidden = false): Promise<RenderedPage> {
      const page = await doc.getPage(pageNumber);
      const unit = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: PDF_SCALE });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport, intent: hidden ? 'print' : 'display' }).promise;
      const words = await pageWords(page, viewport);
      page.cleanup();
      return { canvas, pointWidth: unit.width, pointHeight: unit.height, words };
    },
    async words(pageNumber: number): Promise<PageWord[]> {
      const page = await doc.getPage(pageNumber);
      const words = await pageWords(page, page.getViewport({ scale: PDF_SCALE }));
      page.cleanup();
      return words;
    },
    close(): void {
      void loading.destroy();
    },
  };
}

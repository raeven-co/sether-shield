// Page side of OCR: prepares an image, hands it to the worker (ocr-worker.ts)
// and maps the words back onto the image's own pixels. Used by the Composer
// and by the offscreen document that checks files dropped into chat sites.

import { parseTsv, type PageWord } from './ocr-core.js';

/** Images narrower than this are read at twice the size: small screen text
 *  reads badly (feasibility run: 20/30 values at 1x, 30/30 upscaled). */
const UPSCALE_BELOW = 1600;
/** Longest side handed to the engine. Larger photos are read scaled down. */
const MAX_SIDE = 4200;
/** The engine holds ~100 MB; let it go after this long unused. */
const IDLE_MS = 120_000;

let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let nextId = 0;
const pending = new Map<number, { resolve: (tsv: string) => void; reject: (e: Error) => void }>();

function stopWorker(reason: string): void {
  worker?.terminate();
  worker = null;
  for (const p of pending.values()) p.reject(new Error(reason));
  pending.clear();
}

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(chrome.runtime.getURL('dist/ocr-worker.js'));
  worker.onmessage = (e: MessageEvent<{ id: number; tsv?: string; error?: string }>) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if (typeof e.data.tsv === 'string') p.resolve(e.data.tsv);
    else p.reject(new Error(e.data.error ?? 'OCR failed'));
  };
  worker.onerror = () => stopWorker('the OCR engine stopped');
  return worker;
}

function recognize(png: ArrayBuffer): Promise<string> {
  clearTimeout(idleTimer);
  const id = ++nextId;
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ id, base: chrome.runtime.getURL('vendor/tesseract'), image: png }, [png]);
  }).finally(() => {
    if (pending.size === 0) idleTimer = setTimeout(() => stopWorker('idle'), IDLE_MS);
  });
}

/** The words in an image, with boxes in the image's own pixels. */
export async function readImage(image: CanvasImageSource, width: number, height: number): Promise<PageWord[]> {
  let scale = width < UPSCALE_BELOW ? 2 : 1;
  if (Math.max(width, height) * scale > MAX_SIDE) scale = MAX_SIDE / Math.max(width, height);
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2D canvas');
  // Transparent pixels read as black: paint the page white first.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const tsv = await recognize(await blob.arrayBuffer());
  const sx = width / canvas.width;
  const sy = height / canvas.height;
  return parseTsv(tsv).map((w) => ({ ...w, x0: w.x0 * sx, x1: w.x1 * sx, y0: w.y0 * sy, y1: w.y1 * sy }));
}

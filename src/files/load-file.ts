// What a dropped or attached file is, and how Sether reads it.
//   image  → OCR on the device → words with boxes
//   pdf    → each page drawn; its own text, or OCR for a scanned page
//   office → the text of .docx / .xlsx / .pptx (goes through the prompt box)
//   text   → .txt, .csv, .md, .json, code, logs (goes through the prompt box)
// Shared by the Composer and the offscreen check of files dropped into chats.

import { readImage } from './ocr-client.js';
import { officeText, type OfficeKind } from './office-text.js';
import { openPdf, MAX_PDF_PAGES } from './pdf-source.js';
import type { PageWord } from './ocr-core.js';

export { fileKind, maxBytes, type FileKind } from './file-kind.js';

/** One page of an image or PDF, as pixels plus the words on it. */
export interface FilePage {
  canvas: HTMLCanvasElement;
  words: PageWord[];
  /** How the words were found: the PDF's own text, or OCR. */
  read: 'text-layer' | 'ocr';
  /** PDF page size in points, for writing the cleaned PDF at the same size. */
  pointWidth?: number;
  pointHeight?: number;
}

/** A page with fewer characters than this is treated as a scan and OCR'd. */
const SCAN_BELOW_CHARS = 12;

/** An image as one page: decoded (upright, as EXIF says) and read with OCR. */
export async function imagePage(file: Blob): Promise<FilePage> {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2D canvas');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const words = await readImage(canvas, canvas.width, canvas.height);
  return { canvas, words, read: 'ocr' };
}

/** A PDF's pages, read one by one so the first shows while the rest load.
 *  `onPage` gets each page as it is ready; resolves with the page count read
 *  and the file's total. */
export async function pdfPages(
  file: Blob,
  onPage: (page: FilePage, index: number, total: number) => void,
  limit = MAX_PDF_PAGES,
): Promise<{ read: number; total: number }> {
  const pdf = await openPdf(await file.arrayBuffer());
  try {
    const count = Math.min(pdf.pageCount, limit);
    for (let n = 1; n <= count; n++) {
      const page = await pdf.render(n);
      const chars = page.words.reduce((sum, w) => sum + w.text.length, 0);
      const scanned = chars < SCAN_BELOW_CHARS;
      const words = scanned ? await readImage(page.canvas, page.canvas.width, page.canvas.height) : page.words;
      onPage({ canvas: page.canvas, words, read: scanned ? 'ocr' : 'text-layer', pointWidth: page.pointWidth, pointHeight: page.pointHeight }, n - 1, pdf.pageCount);
    }
    return { read: count, total: pdf.pageCount };
  } finally {
    pdf.close();
  }
}

/** A PDF's words, page by page, for a check that shows nothing: pages with
 *  their own text are not drawn at all; a scanned page is drawn (off screen)
 *  and read with OCR. */
export async function pdfWords(
  file: Blob,
  onPage: (words: PageWord[]) => void,
  limit: number,
): Promise<{ read: number; total: number }> {
  const pdf = await openPdf(await file.arrayBuffer());
  try {
    const count = Math.min(pdf.pageCount, limit);
    for (let n = 1; n <= count; n++) {
      let words = await pdf.words(n);
      if (words.reduce((sum, w) => sum + w.text.length, 0) < SCAN_BELOW_CHARS) {
        const page = await pdf.render(n, true);
        words = await readImage(page.canvas, page.canvas.width, page.canvas.height);
      }
      onPage(words);
    }
    return { read: count, total: pdf.pageCount };
  } finally {
    pdf.close();
  }
}

/** The text of an Office or text file. */
export async function fileText(file: Blob, kind: OfficeKind | 'text'): Promise<string> {
  if (kind === 'text') return (await file.text()).replace(/\r\n?/g, '\n');
  return officeText(new Uint8Array(await file.arrayBuffer()), kind);
}

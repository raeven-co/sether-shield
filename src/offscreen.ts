// The offscreen document: reads a file dropped, pasted or attached on a chat
// site so the page can check it before the site gets it.
//
// Content scripts cannot start the OCR worker (it must come from the
// extension's own origin), so the background worker opens this hidden page on
// demand and relays the file here. It returns the file's text; detection
// runs back in the page, with the user's custom rules and watchlist.
// Offscreen documents only get chrome.runtime, which is all this needs.

import { fileKind } from './files/file-kind.js';
import { fileText, imagePage, pdfWords } from './files/load-file.js';
import { pageText, type PageWord } from './files/ocr-core.js';

/** Pages read for a check. The Composer reads more when the user opens it. */
const CHECK_PDF_PAGES = 10;

export interface ReadFileRequest {
  target: 'offscreen';
  action: 'readFile';
  name: string;
  type: string;
  data: string;
}

export type ReadFileResponse =
  | { ok: true; texts: string[]; pagesRead?: number; pagesTotal?: number }
  | { ok: false; reason: 'unsupported' | 'password' | 'failed' };

/** Both readings of a page: lines kept, and lines joined (a wrapped value). */
function texts(words: readonly PageWord[]): string[] {
  return [pageText(words, false).text, pageText(words, true).text];
}

async function read(req: ReadFileRequest): Promise<ReadFileResponse> {
  const kind = fileKind(req);
  if (!kind) return { ok: false, reason: 'unsupported' };
  const bytes = Uint8Array.from(atob(req.data), (c) => c.charCodeAt(0));
  const file = new Blob([bytes], { type: req.type });
  try {
    if (kind === 'image') return { ok: true, texts: texts((await imagePage(file)).words) };
    if (kind === 'pdf') {
      const out: string[] = [];
      const { read: pagesRead, total } = await pdfWords(file, (words) => out.push(...texts(words)), CHECK_PDF_PAGES);
      return { ok: true, texts: out, pagesRead, pagesTotal: total };
    }
    return { ok: true, texts: [await fileText(file, kind)] };
  } catch (e) {
    return { ok: false, reason: e instanceof Error && e.message === 'password' ? 'password' : 'failed' };
  }
}

chrome.runtime.onMessage.addListener((message: ReadFileRequest, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || message?.target !== 'offscreen' || message.action !== 'readFile') return;
  void read(message).then(sendResponse);
  return true;
});

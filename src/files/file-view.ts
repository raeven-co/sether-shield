// The Composer's file view: an image or PDF with Sether's covers on it.
//
// Sether reads the page (OCR, or the PDF's own text), the detector flags what
// is sensitive, and each finding gets a cover: a label, a decoy, or a black
// box, following the Composer's mode. The user checks the preview, clicks any
// word to cover what was missed, drags across anything else (a face, a
// signature), changes a cover's kind or text, and sends out a cleaned copy:
// copied, downloaded, added to the chat box, or as text. The preview and the
// output are drawn by the same code (redact-render.ts).
//
// Policy (labels, decoys, the vault, stats) stays in composer.ts and comes in
// through FileViewDeps; this file handles pages, covers and output.

import { boxAround, findOnPage, pageText, type Box, type PageWord } from './ocr-core.js';
import { drawCovers, type Cover, type CoverAction } from './redact-render.js';
import { imagePage, pdfPages, type FilePage } from './load-file.js';
import { imagesToPdf } from './pdf-writer.js';

export interface Planned {
  action: CoverAction;
  replacement: string;
}

export interface CommitItem {
  type: string;
  value: string;
  replacement: string;
  decoy: boolean;
}

export interface FileViewDeps {
  /** Findings in a page's text, with values already swapped in left out. */
  detect(text: string): { type: string; value: string; start: number; end: number }[];
  /** A cover for each finding, as Scrub all would replace it in a prompt.
   *  `taken` holds replacements already on this file. */
  plan(items: { type: string; value: string }[], taken: ReadonlySet<string>): Planned[];
  /** A numbered label / a decoy for a value, when the user switches a cover. */
  labelFor(item: { type: string; value: string }, taken: ReadonlySet<string>): string;
  decoyFor(item: { type: string; value: string }): string;
  /** The kind of value a hand-picked word is (email, name, …). */
  typeOf(value: string): string;
  category(type: string): string;
  /** Remember what left (vault, stats, history), so replies restore. */
  commit(items: CommitItem[]): Promise<void>;
  insertFile(blob: Blob, name: string): Promise<void>;
  toDraft(text: string): void;
  notice(text: string, tone: 'warn' | 'ok' | 'info'): void;
  t(key: string, ...subs: string[]): string;
  /** Back to the prompt box. */
  close(): void;
}

interface Region {
  id: number;
  page: number;
  boxes: Box[];
  /** Words this cover hides, on its page. */
  words: number[];
  /** Detector type ('' for an area with no words). */
  type: string;
  /** What it hides, as read ('' for an area with no words). */
  value: string;
  action: CoverAction;
  /** The label or decoy drawn on it. */
  text: string;
  /** Hand-picked (a clicked word or a drawn area), not found by the detector. */
  manual: boolean;
}

interface PageView {
  page: FilePage;
  view: HTMLCanvasElement;
  marks: HTMLDivElement;
}

/** Padding around covers: a share of the line height, never under 2 px. */
function padFor(words: readonly PageWord[]): number {
  const heights = words.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  const median = heights[heights.length >> 1] ?? 10;
  return Math.max(2, Math.round(median * 0.18));
}

/** A clicked word's value without the punctuation stuck to it ("Okafor,"). */
function cleanWord(text: string): string {
  return text.replace(/^[("'[{<«“‘]+|[)"'\]}>»”’.,;:!?]+$/gu, '') || text;
}

const DRAG_MIN = 6;

export class FileView {
  readonly #deps: FileViewDeps;
  readonly #root: HTMLElement;
  readonly #pagesEl: HTMLElement;
  readonly #listEl: HTMLUListElement;
  readonly #statusEl: HTMLElement;
  readonly #nameEl: HTMLElement;
  readonly #copyBtn: HTMLButtonElement;
  readonly #downloadBtn: HTMLButtonElement;
  #pages: PageView[] = [];
  #regions: Region[] = [];
  #nextId = 1;
  #file: File | null = null;
  #kind: 'image' | 'pdf' = 'image';
  /** Bumped on every open: late pages from an older file are dropped. */
  #session = 0;
  #loading = false;
  #committed = new Set<number>();

  constructor(root: HTMLElement, deps: FileViewDeps) {
    this.#root = root;
    this.#deps = deps;
    const $ = <T extends HTMLElement>(sel: string): T => {
      const el = root.querySelector<T>(sel);
      if (!el) throw new Error(`file view is missing ${sel}`);
      return el;
    };
    this.#pagesEl = $('.file-pages');
    this.#listEl = $<HTMLUListElement>('.file-regions');
    this.#statusEl = $('.file-status');
    this.#nameEl = $('.file-name');
    this.#copyBtn = $<HTMLButtonElement>('.file-copy');
    this.#downloadBtn = $<HTMLButtonElement>('.file-download');
    $('.file-back').addEventListener('click', () => this.close());
    this.#copyBtn.addEventListener('click', () => void this.#copyImage());
    this.#downloadBtn.addEventListener('click', () => void this.#download());
    $('.file-insert').addEventListener('click', () => void this.#addToChat());
    $('.file-as-text').addEventListener('click', () => void this.#useAsText());
  }

  get isOpen(): boolean {
    return !this.#root.hidden;
  }

  /** Show `file` (an image or a PDF) with its covers. True when pages loaded;
   *  false on password/failure (or if a newer open replaced this one). */
  async open(file: File, kind: 'image' | 'pdf'): Promise<boolean> {
    const session = ++this.#session;
    this.#file = file;
    this.#kind = kind;
    this.#pages = [];
    this.#regions = [];
    this.#committed.clear();
    this.#pagesEl.replaceChildren();
    this.#listEl.replaceChildren();
    this.#nameEl.textContent = file.name;
    this.#root.hidden = false;
    this.#copyBtn.hidden = kind !== 'image';
    this.#downloadBtn.textContent = this.#deps.t(kind === 'pdf' ? 'fileDownloadPdf' : 'fileDownload');
    this.#setBusy(true);
    this.#status(this.#deps.t('fileReading', file.name));
    try {
      if (kind === 'image') {
        const page = await imagePage(file);
        if (session !== this.#session) return false;
        this.#addPage(page);
      } else {
        const { read, total } = await pdfPages(file, (page, index, count) => {
          if (session !== this.#session) return;
          this.#addPage(page);
          if (index + 1 < Math.min(count, 999)) this.#status(this.#deps.t('fileReadingPage', String(index + 2), String(count)));
        });
        if (session !== this.#session) return false;
        if (total > read) this.#deps.notice(this.#deps.t('filePagesCapped', String(read), String(total)), 'info');
      }
      this.#summary();
      return true;
    } catch (e) {
      if (session !== this.#session) return false;
      const message = e instanceof Error && e.message === 'password' ? 'filePassword' : 'fileFailed';
      this.#status(this.#deps.t(message), 'warn');
      return false;
    } finally {
      if (session === this.#session) this.#setBusy(false);
    }
  }

  close(): void {
    this.#session++;
    this.#root.hidden = true;
    this.#pagesEl.replaceChildren();
    this.#listEl.replaceChildren();
    this.#pages = [];
    this.#regions = [];
    this.#file = null;
    this.#deps.close();
  }

  // ── Pages ───────────────────────────────────────────────────────────────

  #addPage(page: FilePage): void {
    const index = this.#pages.length;
    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    const view = document.createElement('canvas');
    view.setAttribute('role', 'img');
    view.setAttribute('aria-label', this.#deps.t('filePagePreview', String(index + 1)));
    const marks = document.createElement('div');
    marks.className = 'marks';
    sheet.append(view, marks);
    this.#pagesEl.append(sheet);
    const pv: PageView = { page, view, marks };
    this.#pages.push(pv);

    const { width, height } = page.canvas;
    page.words.forEach((w, i) => {
      const hit = document.createElement('div');
      hit.className = 'w';
      hit.dataset.word = String(i);
      place(hit, w, width, height);
      marks.append(hit);
    });
    this.#wireMarks(pv, index);

    // The detector's findings on this page.
    const pad = padFor(page.words);
    const findings = findOnPage(page.words, (text) => this.#deps.detect(text), pad);
    const planned = this.#plan(findings);
    findings.forEach((f, i) => {
      const cover = planned[i] ?? { action: 'redact', replacement: '' };
      this.#regions.push({
        id: this.#nextId++,
        page: index,
        boxes: f.boxes,
        words: f.words,
        type: f.type,
        value: f.value,
        action: cover.action,
        text: cover.replacement,
        manual: false,
      });
    });
    this.#redraw(index);
    this.#renderList();
  }

  /** Covers for new findings: the same value already on this file keeps its
   *  cover; the rest are planned together so labels never repeat. */
  #plan(items: readonly { type: string; value: string }[]): Planned[] {
    const known = new Map(this.#regions.filter((r) => r.value).map((r) => [r.value, { action: r.action, replacement: r.text }]));
    const fresh = items.filter((it) => !known.has(it.value));
    const planned = fresh.length ? this.#deps.plan(fresh, this.#taken()) : [];
    const byValue = new Map(fresh.map((it, i) => [it.value, planned[i]]));
    return items.map((it) => known.get(it.value) ?? byValue.get(it.value) ?? { action: 'redact', replacement: '' });
  }

  #taken(): Set<string> {
    return new Set(this.#regions.map((r) => r.text).filter(Boolean));
  }

  #redraw(pageIndex: number): void {
    const pv = this.#pages[pageIndex];
    if (!pv) return;
    drawCovers(pv.page.canvas, pv.view, this.#covers(pageIndex));
    const { width, height } = pv.page.canvas;
    pv.marks.querySelectorAll('.cover').forEach((n) => n.remove());
    for (const r of this.#regions.filter((x) => x.page === pageIndex)) {
      for (const b of r.boxes) {
        const el = document.createElement('div');
        el.className = 'cover';
        el.dataset.region = String(r.id);
        el.title = this.#deps.t('fileRemoveCover');
        place(el, b, width, height);
        pv.marks.append(el);
      }
    }
    pv.marks.querySelectorAll<HTMLElement>('.w').forEach((n) => {
      n.classList.toggle('covered', this.#regions.some((r) => r.page === pageIndex && r.words.includes(Number(n.dataset.word))));
    });
  }

  #covers(pageIndex: number): Cover[] {
    return this.#regions.filter((r) => r.page === pageIndex).map((r) => ({ boxes: r.boxes, action: r.action, text: r.text }));
  }

  // ── Clicking and dragging on a page ─────────────────────────────────────

  #wireMarks(pv: PageView, pageIndex: number): void {
    let start: { x: number; y: number } | null = null;
    // Pointer capture makes the overlay the target of every later event, so
    // what was under the pointer is taken when it went down.
    let pressed: HTMLElement | null = null;
    let drag: HTMLDivElement | null = null;
    const local = (e: PointerEvent): { x: number; y: number } => {
      const r = pv.marks.getBoundingClientRect();
      const sx = pv.page.canvas.width / r.width;
      const sy = pv.page.canvas.height / r.height;
      return { x: (e.clientX - r.left) * sx, y: (e.clientY - r.top) * sy };
    };
    pv.marks.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      start = local(e);
      pressed = (e.target as Element | null)?.closest<HTMLElement>('.cover, .w') ?? null;
      pv.marks.setPointerCapture(e.pointerId);
    });
    pv.marks.addEventListener('pointermove', (e) => {
      if (!start) return;
      const p = local(e);
      const box = { x0: Math.min(start.x, p.x), y0: Math.min(start.y, p.y), x1: Math.max(start.x, p.x), y1: Math.max(start.y, p.y) };
      if (!drag && box.x1 - box.x0 < DRAG_MIN && box.y1 - box.y0 < DRAG_MIN) return;
      if (!drag) {
        drag = document.createElement('div');
        drag.className = 'drag';
        pv.marks.append(drag);
      }
      place(drag, box, pv.page.canvas.width, pv.page.canvas.height);
    });
    const finish = (e: PointerEvent): void => {
      if (!start) return;
      const p = local(e);
      const box = { x0: Math.min(start.x, p.x), y0: Math.min(start.y, p.y), x1: Math.max(start.x, p.x), y1: Math.max(start.y, p.y) };
      start = null;
      if (drag) {
        drag.remove();
        drag = null;
        this.#addArea(pageIndex, box);
        return;
      }
      const target = pressed;
      pressed = null;
      if (target?.classList.contains('cover')) this.#remove(Number(target.dataset.region));
      else if (target?.classList.contains('w')) this.#toggleWord(pageIndex, Number(target.dataset.word));
    };
    pv.marks.addEventListener('pointerup', finish);
    pv.marks.addEventListener('pointercancel', () => {
      start = null;
      drag?.remove();
      drag = null;
    });
  }

  /** Cover a word the detector missed, joining a hand-picked cover on the
   *  word beside it ("Bola" then "Ade" is one name, one label). */
  #toggleWord(pageIndex: number, word: number): void {
    const covering = this.#regions.find((r) => r.page === pageIndex && r.words.includes(word));
    if (covering) {
      this.#remove(covering.id);
      return;
    }
    const words = this.#pages[pageIndex]?.page.words ?? [];
    const w = words[word];
    if (!w) return;
    const pad = padFor(words);
    const neighbour = this.#regions.find(
      (r) => r.manual && r.page === pageIndex && r.value && r.words.some((i) => Math.abs(i - word) === 1 && words[i]?.line === w.line),
    );
    if (neighbour) {
      neighbour.words = [...neighbour.words, word].sort((a, b) => a - b);
      neighbour.boxes = boxAround(words, neighbour.words, pad);
      neighbour.value = neighbour.words.map((i) => cleanWord(words[i]?.text ?? '')).join(' ').trim();
      neighbour.type = this.#deps.typeOf(neighbour.value);
      const others = new Set([...this.#taken()].filter((t) => t !== neighbour.text));
      neighbour.text = this.#replacementFor(neighbour, neighbour.action, others);
    } else {
      const value = cleanWord(w.text);
      const type = this.#deps.typeOf(value);
      const planned = this.#plan([{ type, value }])[0] ?? { action: 'redact', replacement: '' };
      this.#regions.push({
        id: this.#nextId++,
        page: pageIndex,
        boxes: boxAround(words, [word], pad),
        words: [word],
        type,
        value,
        action: planned.action,
        text: planned.replacement,
        manual: true,
      });
    }
    this.#redraw(pageIndex);
    this.#renderList();
  }

  /** Cover a dragged area: black by default, it may hold no words at all. */
  #addArea(pageIndex: number, box: Box): void {
    const words = this.#pages[pageIndex]?.page.words ?? [];
    const inside = words
      .map((w, i) => ({ w, i }))
      .filter(({ w }) => {
        const cx = (w.x0 + w.x1) / 2;
        const cy = (w.y0 + w.y1) / 2;
        return cx >= box.x0 && cx <= box.x1 && cy >= box.y0 && cy <= box.y1;
      })
      .map(({ i }) => i);
    const value = inside.map((i) => cleanWord(words[i]?.text ?? '')).join(' ').trim();
    this.#regions.push({
      id: this.#nextId++,
      page: pageIndex,
      boxes: [box],
      words: inside,
      type: value ? this.#deps.typeOf(value) : '',
      value,
      action: 'redact',
      text: '',
      manual: true,
    });
    this.#redraw(pageIndex);
    this.#renderList();
  }

  #remove(id: number): void {
    const r = this.#regions.find((x) => x.id === id);
    if (!r) return;
    this.#regions = this.#regions.filter((x) => x.id !== id);
    this.#redraw(r.page);
    this.#renderList();
  }

  #replacementFor(r: Region, action: CoverAction, taken: ReadonlySet<string>): string {
    if (action === 'redact') return '';
    const item = { type: r.type || 'CUSTOM', value: r.value };
    if (action === 'decoy') return r.value ? this.#deps.decoyFor(item) : '';
    return r.value ? this.#deps.labelFor(item, taken) : '';
  }

  // ── The list of covers ──────────────────────────────────────────────────

  #renderList(): void {
    const t = this.#deps.t;
    const rows = this.#regions.map((r) => {
      const li = el('li', 'match-row region-row');
      li.dataset.region = String(r.id);
      const info = el('div', 'match-info');
      const meta = el('div', 'match-meta');
      const category = r.value ? this.#deps.category(r.type) : t('fileAreaDrawn');
      meta.append(el('span', r.action === 'decoy' ? 'match-dot decoy' : 'match-dot'), el('span', 'match-cat', category));
      if (this.#pages.length > 1) meta.append(el('span', 'page-tag', t('filePage', String(r.page + 1))));
      const preview = el('div', 'match-preview');
      if (r.value) preview.append(el('span', 'match-orig', r.value), el('span', 'match-arrow', '→'));
      const select = el('select', 'r-action');
      select.setAttribute('aria-label', t('fileCoverKind'));
      for (const [value, key] of [['label', 'fileActionLabel'], ['decoy', 'fileActionDecoy'], ['redact', 'fileActionRedact']] as const) {
        const option = el('option', '', t(key));
        option.value = value;
        if (!r.value && value !== 'redact') option.disabled = true;
        select.append(option);
      }
      select.value = r.action;
      select.addEventListener('change', () => {
        const action = select.value as CoverAction;
        const taken = new Set([...this.#taken()].filter((x) => x !== r.text));
        r.action = action;
        r.text = this.#replacementFor(r, action, taken);
        this.#redraw(r.page);
        this.#renderList();
      });
      preview.append(select);
      if (r.action !== 'redact') {
        const input = el('input', 'r-text');
        input.type = 'text';
        input.value = r.text;
        input.dir = 'ltr'; // labels and decoys are left-to-right values
        input.setAttribute('aria-label', t('fileReplacement'));
        input.addEventListener('input', () => {
          r.text = input.value;
          this.#redraw(r.page);
        });
        preview.append(input);
      }
      info.append(meta, preview);
      const actions = el('div', 'match-actions');
      const remove = el('button', 'match-dismiss', '×');
      remove.type = 'button';
      remove.title = t('fileRemoveCover');
      remove.setAttribute('aria-label', t('fileRemoveCover'));
      remove.addEventListener('click', () => this.#remove(r.id));
      actions.append(remove);
      li.append(info, actions);
      // Pointing at a row lights up its cover on the page.
      const hot = (on: boolean): void => {
        this.#pages[r.page]?.marks.querySelectorAll<HTMLElement>(`.cover[data-region="${r.id}"]`).forEach((n) => n.classList.toggle('hot', on));
      };
      li.addEventListener('mouseenter', () => hot(true));
      li.addEventListener('mouseleave', () => hot(false));
      return li;
    });
    this.#listEl.replaceChildren(...rows);
    if (!this.#loading) this.#summary();
  }

  #summary(): void {
    const n = this.#regions.length;
    this.#status(n > 0 ? this.#deps.t('fileFound', String(n)) : this.#deps.t('fileNothingFound'), n > 0 ? 'ok' : 'info');
  }

  #status(text: string, tone: 'ok' | 'warn' | 'info' = 'info'): void {
    this.#statusEl.textContent = text;
    this.#statusEl.className = `file-status ${tone}`;
  }

  #setBusy(busy: boolean): void {
    this.#loading = busy;
    this.#root.classList.toggle('busy', busy);
    this.#root.querySelectorAll<HTMLButtonElement>('.file-actions button').forEach((b) => {
      b.disabled = busy;
    });
  }

  // ── Output ──────────────────────────────────────────────────────────────

  /** Record the labels and decoys about to leave, once each. */
  async #commit(): Promise<void> {
    const fresh = this.#regions.filter((r) => !this.#committed.has(r.id));
    fresh.forEach((r) => this.#committed.add(r.id));
    const items = fresh
      .filter((r) => r.value && r.action !== 'redact' && r.text && r.text !== r.value)
      .map((r) => ({ type: r.type || 'CUSTOM', value: r.value, replacement: r.text, decoy: r.action === 'decoy' }));
    if (fresh.length) await this.#deps.commit(items);
  }

  #outName(ext: string): string {
    const base = (this.#file?.name ?? 'file').replace(/\.[^.]+$/, '');
    return `${base}-clean.${ext}`;
  }

  async #imageBlob(): Promise<{ blob: Blob; name: string }> {
    const jpeg = this.#file?.type === 'image/jpeg';
    const type = jpeg ? 'image/jpeg' : 'image/png';
    const first = this.#pages[0];
    if (!first) throw new Error('no page');
    const blob = await canvasBlob(first.view, type, 0.92);
    return { blob, name: this.#outName(jpeg ? 'jpg' : 'png') };
  }

  async #pdfBlob(): Promise<{ blob: Blob; name: string }> {
    const pages = [];
    for (const pv of this.#pages) {
      const jpeg = new Uint8Array(await (await canvasBlob(pv.view, 'image/jpeg', 0.9)).arrayBuffer());
      pages.push({
        jpeg,
        pixelWidth: pv.view.width,
        pixelHeight: pv.view.height,
        width: pv.page.pointWidth ?? pv.view.width * 0.75,
        height: pv.page.pointHeight ?? pv.view.height * 0.75,
      });
    }
    const bytes = imagesToPdf(pages);
    return { blob: new Blob([bytes.slice().buffer], { type: 'application/pdf' }), name: this.#outName('pdf') };
  }

  #output(): Promise<{ blob: Blob; name: string }> {
    return this.#kind === 'pdf' ? this.#pdfBlob() : this.#imageBlob();
  }

  async #copyImage(): Promise<void> {
    if (!this.#pages.length) return;
    try {
      await this.#commit();
      // The clipboard takes PNG only.
      const first = this.#pages[0];
      if (!first) return;
      const blob = await canvasBlob(first.view, 'image/png');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      this.#deps.notice(this.#deps.t('composerCopied'), 'ok');
    } catch {
      this.#deps.notice(this.#deps.t('copyFailed'), 'warn');
    }
  }

  async #download(): Promise<void> {
    if (!this.#pages.length) return;
    await this.#commit();
    const { blob, name } = await this.#output();
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 30_000);
    this.#deps.notice(this.#deps.t('fileSaved', name), 'ok');
  }

  async #addToChat(): Promise<void> {
    if (!this.#pages.length) return;
    await this.#commit();
    const { blob, name } = await this.#output();
    await this.#deps.insertFile(blob, name);
  }

  /** The pages' text, with each cover's label or decoy in place of what it hides. */
  async #useAsText(): Promise<void> {
    if (!this.#pages.length) return;
    await this.#commit();
    const parts = this.#pages.map((pv, p) => textWithCovers(pv.page.words, this.#regions.filter((r) => r.page === p)));
    this.#deps.toDraft(parts.filter((s) => s.trim()).join('\n\n'));
    this.close();
  }
}

/** Page text with covered words replaced: each cover's text once, where its
 *  first word was. A black box reads [redacted]. */
export function textWithCovers(words: readonly PageWord[], regions: readonly Pick<Region, 'id' | 'words' | 'boxes' | 'action' | 'text'>[]): string {
  const page = pageText(words, false);
  const owner = new Map<number, (typeof regions)[number]>();
  for (const r of regions) {
    for (const i of r.words) owner.set(i, r);
    // An area drawn without words still hides any word whose middle it covers.
    if (r.words.length === 0) {
      words.forEach((w, i) => {
        const cx = (w.x0 + w.x1) / 2;
        const cy = (w.y0 + w.y1) / 2;
        if (r.boxes.some((b) => cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1)) owner.set(i, r);
      });
    }
  }
  let out = '';
  const said = new Set<number>();
  page.spans.forEach((span, n) => {
    const r = owner.get(span.word);
    let piece = page.text.slice(span.start, span.end);
    if (r) {
      if (said.has(r.id)) piece = '';
      else {
        said.add(r.id);
        piece = r.action === 'redact' || !r.text ? '[redacted]' : r.text;
      }
    }
    const next = page.spans[n + 1];
    const gap = next ? page.text.slice(span.end, next.start) : '';
    // Drop the separator after a swallowed word, so "[Name 1] Ade" never happens.
    out += piece + (piece || !r ? gap : '');
  });
  return out.replace(/[ \t]+\n/g, '\n').trim();
}

function place(node: HTMLElement, b: Box, width: number, height: number): void {
  node.style.left = `${(b.x0 / width) * 100}%`;
  node.style.top = `${(b.y0 / height) * 100}%`;
  node.style.width = `${((b.x1 - b.x0) / width) * 100}%`;
  node.style.height = `${((b.y1 - b.y0) / height) * 100}%`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), type, quality);
  });
}

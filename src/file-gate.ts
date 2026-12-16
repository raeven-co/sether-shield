// Checks images and documents before a chat site gets them.
//
// On a protected site, with "Check images and files" on, a file pasted,
// dropped or attached is held in the capture phase, before the site's own
// handlers see it, and read on the device (the offscreen page runs the OCR
// and PDF readers; detection runs here, with the user's rules and watchlist).
//   nothing found → the file goes through as if Sether were not there
//   something found → it waits: clean it in the Composer, send anyway, remove
//   unreadable → it waits: send anyway, or remove
//   no check left (free checks spent, no Pro) → it waits unchecked: remove,
//     or send without a check
// Handing a file back to the site uses the same route it came by: a paste, a
// drop, or the site's own file input. Shipped off by default (beta) until it
// is proven on each chat site's upload path.

import { fileKind, maxBytes } from './files/file-kind.js';

export type Via =
  | { kind: 'paste' | 'drop'; target: EventTarget | null }
  | { kind: 'input'; input: HTMLInputElement };

export interface Finding {
  type: string;
  value: string;
}

export interface HeldFile {
  file: File;
  /** unchecked: no check could be taken (free checks spent); the user decides. */
  status: 'checking' | 'clean' | 'flagged' | 'unreadable' | 'skipped' | 'unchecked';
  findings: Finding[];
}

export interface Hold {
  id: number;
  via: Via;
  files: HeldFile[];
}

export interface GateDeps {
  /** Site protected, Sether on, and the file check switched on. */
  enabled(): boolean;
  /** Findings in a text, with values Sether already swapped in left out. */
  detect(text: string): Finding[];
  /** Show the hold (null: nothing held). */
  render(hold: Hold | null): void;
  toast(text: string): void;
  t(key: string, ...subs: string[]): string;
  /** The chat box, for a file going back by paste when its target is gone. */
  editor(): HTMLElement | null;
  /** Take the use a successful check costs (free tries without Pro). Called
   *  once per readable file after the read works. False: that file and any
   *  still waiting stay unchecked. */
  claim?(): Promise<boolean>;
}

type ReadResult = { ok: true; texts: string[] } | { ok: false; reason: string };

function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function filesOf(list: FileList | null | undefined): File[] {
  return list ? Array.from(list) : [];
}

export class FileGate {
  readonly #deps: GateDeps;
  #hold: Hold | null = null;
  #seq = 0;
  /** >0 while Sether hands a file to the site: its own events pass. */
  #releasing = 0;
  /** File inputs whose current selection is held (input fires before change). */
  readonly #heldInputs = new WeakSet<HTMLInputElement>();
  /** The file waiting in the Composer, and the route the clean copy goes back by. */
  #forComposer: { file: File; via: Via } | null = null;
  #attached = false;

  constructor(deps: GateDeps) {
    this.#deps = deps;
  }

  get hold(): Hold | null {
    return this.#hold;
  }

  attach(): void {
    if (this.#attached) return;
    this.#attached = true;
    window.addEventListener('paste', this.#onPaste, true);
    window.addEventListener('drop', this.#onDrop, true);
    window.addEventListener('input', this.#onInput, true);
    window.addEventListener('change', this.#onInput, true);
  }

  detach(): void {
    if (!this.#attached) return;
    this.#attached = false;
    window.removeEventListener('paste', this.#onPaste, true);
    window.removeEventListener('drop', this.#onDrop, true);
    window.removeEventListener('input', this.#onInput, true);
    window.removeEventListener('change', this.#onInput, true);
    this.#hold = null;
  }

  // ── Catching files on the way in ────────────────────────────────────────

  #wants(files: readonly File[]): boolean {
    return this.#releasing === 0 && this.#deps.enabled() && files.some((f) => fileKind(f) !== null);
  }

  #onPaste = (e: ClipboardEvent): void => {
    // A copy from Excel, Word or a web page carries its text and a picture of
    // it; sites paste the text, which the prompt check scans as usual. Only a
    // paste that is files alone (a screenshot, a copied file) is held.
    if (e.clipboardData?.getData('text/plain').trim()) return;
    const files = filesOf(e.clipboardData?.files);
    if (!this.#wants(files)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    void this.#check(files, { kind: 'paste', target: e.target });
  };

  #onDrop = (e: DragEvent): void => {
    const files = filesOf(e.dataTransfer?.files);
    if (!this.#wants(files)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    // The site saw the drag start; tell it the drag ended so its drop overlay goes.
    this.#releasing++;
    try {
      e.target?.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));
    } finally {
      this.#releasing--;
    }
    void this.#check(files, { kind: 'drop', target: e.target });
  };

  /** A file input: Chrome fires input, then change. Both stop here. */
  #onInput = (e: Event): void => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.type !== 'file') return;
    if (this.#heldInputs.has(input) && this.#releasing === 0) {
      e.stopImmediatePropagation();
      if (e.type === 'change') this.#heldInputs.delete(input);
      return;
    }
    const files = filesOf(input.files);
    if (!this.#wants(files)) return;
    e.stopImmediatePropagation();
    if (e.type === 'input') this.#heldInputs.add(input);
    void this.#check(files, { kind: 'input', input });
  };

  // ── Reading ─────────────────────────────────────────────────────────────

  async #read(file: File): Promise<ReadResult> {
    try {
      const res = (await chrome.runtime.sendMessage({
        action: 'checkFile',
        name: file.name,
        type: file.type,
        data: await base64(file),
      })) as ReadResult | undefined;
      return res ?? { ok: false, reason: 'failed' };
    } catch {
      return { ok: false, reason: 'failed' };
    }
  }

  async #check(files: File[], via: Via): Promise<void> {
    const id = ++this.#seq;
    // Too large to read is known before reading: such a file costs no free check.
    // A failed/password read also costs nothing: the use is taken only after a
    // successful read, one use per file (matches the popup "one file" copy).
    const statusOf = (file: File): HeldFile['status'] => {
      const kind = fileKind(file);
      if (!kind) return 'skipped';
      return file.size > maxBytes(kind) ? 'unreadable' : 'checking';
    };
    const hold: Hold = { id, via, files: files.map((file) => ({ file, status: statusOf(file), findings: [] })) };
    this.#hold = hold;
    this.#deps.render(hold);
    for (const h of hold.files) {
      if (h.status !== 'checking') continue;
      const res = await this.#read(h.file);
      if (this.#hold?.id !== id) return; // sent or removed while reading
      if (!res.ok) {
        h.status = 'unreadable';
        this.#deps.render(hold);
        continue;
      }
      if (this.#deps.claim && !(await this.#deps.claim())) {
        if (this.#hold?.id !== id) return;
        h.status = 'unchecked';
        for (const rest of hold.files) if (rest.status === 'checking') rest.status = 'unchecked';
        this.#deps.render(hold);
        return;
      }
      if (this.#hold?.id !== id) return;
      const seen = new Map<string, Finding>();
      for (const text of res.texts) {
        for (const f of this.#deps.detect(text)) seen.set(`${f.type}:${f.value}`, { type: f.type, value: f.value });
      }
      h.findings = [...seen.values()];
      h.status = h.findings.length ? 'flagged' : 'clean';
      this.#deps.render(hold);
    }
    if (this.#hold?.id !== id) return;
    if (hold.files.every((h) => h.status === 'clean' || h.status === 'skipped')) {
      const name = hold.files.find((h) => h.status === 'clean')?.file.name ?? '';
      this.#release(hold);
      if (name) this.#deps.toast(this.#deps.t('fileCheckClean', name));
      return;
    }
    this.#deps.render(hold);
  }

  // ── The user's choice ───────────────────────────────────────────────────

  /** Send the held files to the site as they are. */
  sendAnyway(): void {
    if (this.#hold) this.#release(this.#hold);
  }

  /** Drop the held files: the site never sees them. */
  remove(): void {
    const hold = this.#hold;
    if (!hold) return;
    this.#hold = null;
    if (hold.via.kind === 'input') {
      hold.via.input.value = '';
      this.#heldInputs.delete(hold.via.input);
    }
    this.#deps.render(null);
    this.#deps.toast(this.#deps.t('fileCheckRemoved', hold.files[0]?.file.name ?? ''));
  }

  /** Keep the first flagged file for the Composer; the rest go through now. */
  cleanInComposer(): boolean {
    const hold = this.#hold;
    const flagged = hold?.files.find((h) => h.status === 'flagged' || h.status === 'unreadable');
    if (!hold || !flagged) return false;
    this.#forComposer = { file: flagged.file, via: hold.via };
    const others = hold.files.filter((h) => h !== flagged && (h.status === 'clean' || h.status === 'skipped'));
    this.#hold = null;
    if (hold.via.kind === 'input') this.#heldInputs.delete(hold.via.input);
    if (others.length) this.#deliver(others.map((h) => h.file), hold.via);
    this.#deps.render(null);
    return true;
  }

  /** The file the Composer asked for (once). */
  async takeForComposer(): Promise<{ name: string; type: string; data: string } | null> {
    const held = this.#forComposer;
    if (!held) return null;
    return { name: held.file.name, type: held.file.type, data: await base64(held.file) };
  }

  /** Put a file into the chat: the Composer's cleaned copy goes back the way
   *  the original came, else as a paste into the chat box. */
  insert(file: File): boolean {
    const via = this.#forComposer?.via ?? { kind: 'paste', target: null };
    this.#forComposer = null;
    return this.#deliver([file], via);
  }

  // ── Handing files to the site ───────────────────────────────────────────

  #release(hold: Hold): void {
    this.#hold = null;
    if (hold.via.kind === 'input') this.#heldInputs.delete(hold.via.input);
    this.#deliver(hold.files.map((h) => h.file), hold.via);
    this.#deps.render(null);
  }

  /** Dispatch the files the way they first arrived. True when dispatched. */
  #deliver(files: File[], via: Via): boolean {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    this.#releasing++;
    try {
      if (via.kind === 'input' && via.input.isConnected) {
        via.input.files = dt.files;
        via.input.dispatchEvent(new Event('input', { bubbles: true }));
        via.input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      const original = via.kind !== 'input' && via.target instanceof Node && via.target.isConnected ? via.target : null;
      const target = original ?? this.#deps.editor();
      if (!target) return false;
      if (target instanceof HTMLElement) target.focus();
      if (via.kind === 'drop' && original) {
        for (const type of ['dragenter', 'dragover', 'drop']) {
          target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
      } else {
        target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      }
      return true;
    } finally {
      this.#releasing--;
    }
  }
}

// Sether Composer — the side panel page (a tab on Chrome without side panels).
//
// A prompt box Sether owns. The user writes or pastes here, the same detector
// flags what's sensitive, one click masks or decoys it, and the safe prompt is
// copied or added to the page's chat box. Pasting the AI's reply back turns the
// decoys into the real values again. Nothing here depends on a chat site's
// markup, so a site redesign cannot break detection, scrubbing or restore
// (see composer-core.ts for the incident that made this necessary).
//
// Shares with the in-page shield: the detector, custom rules, the watchlist,
// the mask/decoy setting, stats, redaction history, and the session vault, so
// a decoy made here restores in a reply on the page and vice versa.
// This page makes ZERO network calls (connect-src 'none' in the manifest CSP).

import {
  detect,
  labelFor,
  categoryKey,
  maskValue,
  applyCustomRules,
  applyCustomTerms,
  termForType,
  aliasTypeFor,
  type Match,
} from './detector.js';
import { AliasVault } from '@raeven-co/sether/browser';
import { containsReplacement, replaceWholeValue, restoreWithPairs } from './restore-utils.js';
import { existingLabel, labelledItems, planLabels, straddlesAppliedLabel } from './labels.js';
import { segmentsFor, applySwaps, appendPrompt, type Swap } from './composer-core.js';
import {
  loadTranslations,
  applyPageLocale,
  translate,
  builtinNameKey,
  getCustomRules,
  getCustomTerms,
  getSettings,
  setSettings,
  uiLanguage,
  bumpStats,
  addRedactionRecord,
  loadSessionVault,
  saveSessionVault,
  getComposerDraft,
  setComposerDraft,
  takeComposerInbox,
  VAULT_KEY,
  INBOX_KEY,
  FILE_PENDING_KEY,
  type SessionVaultEntry,
} from './storage.js';
import type { InsertResponse } from './types.js';
import { FileView, type CommitItem, type Planned } from './files/file-view.js';
import { fileKind, fileText, maxBytes } from './files/load-file.js';
import { getProView, openProPage, watchPro } from './pro-client.js';
import type { ProFeature } from './pro-shared.js';
import { claimTry, getTries, watchTries } from './tries-client.js';
import { tryViewsOf, type TryViews } from './tries.js';
import { TRIES_CSS, tryTag, useNote, waitCard } from './tries-ui.js';

// ── State ─────────────────────────────────────────────────────────────────────

/** Replacement strategy: false = mask ("e•••@g•••.com"), true = decoy mode.
 *  The one in effect: decoys need Pro or a free use (see decoysAvailable). */
let aliasMode = false;
/** Decoy mode as chosen, kept while no decoy is available so decoys come back
 *  with Pro or the next free use. */
let aliasModeSetting = false;
/** A valid Sether Pro trial or paid pass (the background worker checks it). */
let proActive = false;
/** Free uses of the Pro features left on this device (see tries.ts). */
let tries: TryViews = tryViewsOf(undefined);
/** This draft already took a free decoy use. One use covers the draft until
 *  it is cleared. */
let decoyGrant = false;

function decoysAvailable(): boolean {
  return proActive || decoyGrant || tries.decoy.ready;
}

function syncAliasMode(): void {
  aliasMode = aliasModeSetting && decoysAvailable();
}

function setAliasMode(setting: boolean): void {
  aliasModeSetting = setting;
  syncAliasMode();
}

/** A watchlist term's action as it runs now: with no decoy available a decoy term masks. */
function actionOf(term: { action?: string }): string | undefined {
  return term.action === 'decoy' && !decoysAvailable() ? 'mask' : term.action;
}

/** replacement → original for everything swapped this browser session, here or
 *  on any page. Mirrored to chrome.storage.session (memory-only, never disk). */
const vault = new Map<string, SessionVaultEntry>();

/** Stable decoys: the same original gets the same decoy all session. */
const aliasVault = new AliasVault();

/** Findings the user waved through. Key = `type:value`. */
const dismissed = new Set<string>();

/** Current findings in the draft, with the replacement each would get. */
let findings: { match: Match; replacement: string; decoy: boolean }[] = [];

/** The draft the user was warned about. A second Copy / Add of the same text
 *  goes through, the way the page's send heads-up works. */
let warnedFor: string | null = null;

let redactCounter = 0;

// ── DOM ───────────────────────────────────────────────────────────────────────

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`composer.html is missing #${id}`);
  return el as T;
}

const draft = byId<HTMLTextAreaElement>('draft');
const highlight = byId<HTMLDivElement>('highlight');
const statusEl = byId<HTMLDivElement>('status');
const findingsEl = byId<HTMLUListElement>('findings');
const protectBtn = byId<HTMLButtonElement>('protectBtn');
const restoreBtn = byId<HTMLButtonElement>('restoreBtn');
const copyBtn = byId<HTMLButtonElement>('copyBtn');
const insertBtn = byId<HTMLButtonElement>('insertBtn');
const clearBtn = byId<HTMLButtonElement>('clearBtn');
const editorBar = byId<HTMLDivElement>('editorBar');
const noticeEl = byId<HTMLDivElement>('notice');
const decoyModeBtn = byId<HTMLButtonElement>('decoyModeBtn');
const replyIn = byId<HTMLTextAreaElement>('replyIn');
const replyOut = byId<HTMLDivElement>('replyOut');
const replyStatus = byId<HTMLDivElement>('replyStatus');
const copyRealBtn = byId<HTMLButtonElement>('copyRealBtn');
const promptView = byId<HTMLDivElement>('promptView');
const attachBtn = byId<HTMLButtonElement>('attachBtn');
const fileIn = byId<HTMLInputElement>('fileIn');

/** Build an element with a class and text. Text only: user content never
 *  goes near innerHTML on this page. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ── i18n ──────────────────────────────────────────────────────────────────────

/** On-screen category for a match type (labels stay English as data). */
function categoryText(type: string): string {
  const label = labelFor(type);
  const key = categoryKey(label) ?? builtinNameKey(label);
  return key ? translate(key) : label;
}

/** Static copy tagged data-i18n / data-i18n-placeholder, as in the popup. */
function applyStaticTranslations(): void {
  applyPageLocale();
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((node) => {
    node.textContent = translate(node.dataset.i18n ?? '');
  });
  document.querySelectorAll<HTMLTextAreaElement>('[data-i18n-placeholder]').forEach((node) => {
    node.placeholder = translate(node.dataset.i18nPlaceholder ?? '');
  });
  decoyModeBtn.textContent = `🎭 ${translate('decoyMode')}`;
  document.title = translate('composerTitle');
  renderTryTags();
}

/** Without Pro, the Pro features show their free uses: "3 free", "⏳ 23h 59m". */
function renderTryTags(): void {
  const tags: [HTMLButtonElement, ProFeature, boolean][] = [
    [decoyModeBtn, 'decoy', proActive || decoyGrant],
    [attachBtn, 'files', proActive],
  ];
  for (const [btn, feature, unlimited] of tags) {
    btn.querySelector('.pro-tag')?.remove();
    if (unlimited) continue;
    const view = tries[feature];
    btn.append(el('span', view.ready ? 'pro-tag' : 'pro-tag wait', tryTag(view, translate, uiLanguage())));
  }
}

/** New counts (a use taken here or anywhere, or a wait over): redraw what depends on them. */
function applyTries(views: TryViews): void {
  tries = views;
  syncAliasMode();
  renderTryTags();
  renderMode();
  render();
}

/** Use a Pro feature once: Pro is never counted, Free takes a free use. With
 *  none left, the countdown card says when the next one is ready. */
async function claimFeature(feature: ProFeature, onGranted?: () => void): Promise<boolean> {
  const res = await claimTry(feature);
  if (res.ok) onGranted?.();
  applyTries(res.tries);
  if (!res.ok) {
    showWaitCard(feature);
    return false;
  }
  const note = useNote(feature, res, translate);
  if (note) showNotice(note, 'info');
  return true;
}

/** A decoy use being asked for: a double click waits on the same answer. */
let decoyClaim: Promise<boolean> | null = null;

/** Decoys for this draft: free under Pro, else one free use until it is cleared. */
function claimDecoy(): Promise<boolean> {
  if (proActive || decoyGrant) return Promise.resolve(true);
  decoyClaim ??= claimFeature('decoy', () => { decoyGrant = true; }).finally(() => { decoyClaim = null; });
  return decoyClaim;
}

// ── Vault ─────────────────────────────────────────────────────────────────────

/** Merge the shared session vault into ours. Entries are never re-pointed. */
async function hydrateVault(): Promise<void> {
  for (const [replacement, e] of await loadSessionVault()) {
    if (vault.has(replacement)) continue;
    vault.set(replacement, e);
    if (e.decoy) aliasVault.set(e.original, replacement, e.type);
  }
}

/** Values already swapped in are not PII: a decoy email is detector-visible
 *  by design, and re-flagging it would offer to scrub our own decoys. */
function isApplied(value: string): boolean {
  return vault.has(value) || aliasVault.originalOf(value) !== undefined;
}

/** Record a swap so it can be restored here, in other tabs, and in replies.
 *  First writer wins on a collision, matching the content script. */
function record(original: string, replacement: string, type: string, decoy: boolean): void {
  if (original === replacement) return;
  if (!vault.has(replacement)) vault.set(replacement, { original, type, decoy });
  if (decoy) aliasVault.set(original, replacement, type);
}

/** Longest replacement first, so a substring cannot clobber a longer one. */
function restorePairs(): [replacement: string, original: string][] {
  return [...vault.entries()]
    .map(([replacement, e]) => [replacement, e.original] as [string, string])
    .sort((a, b) => b[0].length - a[0].length);
}

function redactPlaceholderFor(value: string): string {
  for (const [replacement, e] of vault) {
    if (e.original === value && /^\[redacted-\d+\]$/.test(replacement)) return replacement;
  }
  let p: string;
  do {
    redactCounter++;
    p = `[redacted-${redactCounter}]`;
  } while (vault.has(p));
  return p;
}

// ── Replacement plan (mirrors content.ts replacementFor) ──────────────────────

/** Numbered labels for this render's findings, in reading order. A label
 *  already in the text counts as taken even when the vault has forgotten it
 *  (pasted from an earlier session), or restore would turn both into one. */
function labelPlan(matches: readonly Match[], text: string): Map<string, string> {
  const ordered = [...matches].sort((a, b) => a.start - b.start);
  return planLabels(
    ordered,
    (original) => existingLabel(vault, original),
    (label) => vault.has(label) || text.includes(label),
  );
}

/** What scrubbing inserts for a match. Watchlist terms carry their own action,
 *  which overrides the global label/decoy mode. */
function plan(
  m: Match,
  labels: Map<string, string>,
  masked: Map<string, string>,
): { replacement: string; decoy: boolean } {
  const term = termForType(m.type);
  if (term) {
    if (term.replacement && term.replacement !== m.value) return { replacement: term.replacement, decoy: false };
    const action = actionOf(term);
    if (action === 'decoy') return { replacement: aliasVault.aliasFor(aliasTypeFor(m.value), m.value), decoy: true };
    if (action === 'redact') return { replacement: redactPlaceholderFor(m.value), decoy: false };
    // A mask is shared by every value of the same shape. If this one already
    // stands for a different value (earlier, or in this same scrub), restore
    // would bring that one back instead: use the value's label.
    const mask = maskValue(m.value, m.type);
    const owner = vault.get(mask)?.original ?? masked.get(mask);
    if (owner !== undefined && owner !== m.value) return { replacement: labels.get(m.value) ?? mask, decoy: false };
    masked.set(mask, m.value);
    return { replacement: mask, decoy: false };
  }
  if (aliasMode) return { replacement: aliasVault.aliasFor(m.type, m.value), decoy: true };
  return { replacement: labels.get(m.value) ?? maskValue(m.value, m.type), decoy: false };
}

/** The mask a watchlist "mask" term puts in for this match, else null. */
function termMask(m: Match): string | null {
  const term = termForType(m.type);
  if (!term || (term.replacement && term.replacement !== m.value)) return null;
  const action = actionOf(term);
  if (action === 'decoy' || action === 'redact') return null;
  return maskValue(m.value, m.type);
}

const keyOf = (m: Match): string => `${m.type}:${m.value}`;

// ── Draft editing ─────────────────────────────────────────────────────────────

/** Replace the whole draft through the editing pipeline, so Cmd/Ctrl+Z undoes
 *  a scrub or restore like any other edit. */
function writeDraft(text: string): void {
  if (text === draft.value) return;
  draft.focus();
  draft.select();
  if (!document.execCommand('insertText', false, text)) {
    draft.value = text;
    draft.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

/** Swap the given findings, then every remaining occurrence of anything
 *  already swapped: detection is anchor-based ("my name is Ada Obi"), so a
 *  later bare "Ada Obi" goes unflagged, but once the user decided a value is
 *  sensitive, every occurrence is (same rule as the page's sweepRemaining). */
async function protect(chosen: typeof findings): Promise<void> {
  let selected = chosen;
  if (selected.length === 0 || !findingsAreCurrent()) return;
  if (selected.some((f) => f.decoy) && !proActive && !decoyGrant) {
    const text = draft.value;
    const granted = await claimDecoy();
    if (draft.value !== text) return; // edited meanwhile: the user looks again
    if (!granted) {
      // No decoy left: the same items get the labels the rows now show.
      const keys = new Set(selected.map((f) => keyOf(f.match)));
      selected = findings.filter((f) => keys.has(keyOf(f.match)));
    }
  }
  const swaps: Swap[] = selected.map((f) => ({ start: f.match.start, end: f.match.end, replacement: f.replacement }));
  let text = applySwaps(draft.value, swaps);
  for (const f of selected) record(f.match.value, f.replacement, f.match.type, f.decoy);
  // Longest original first: "Godfrey Lebo" before a bare "Godfrey", or the
  // shorter one claims the first name and the surname goes out in clear.
  const sweep = [...vault].sort((a, b) => b[1].original.length - a[1].original.length);
  for (const [replacement, e] of sweep) {
    if (e.original.length < 4) continue; // too short to sweep safely ("Al", "Bo")
    text = replaceWholeValue(text, e.original, replacement);
  }
  writeDraft(text);
  render(); // the old rows and offsets must not outlive this edit
  void saveSessionVault(vault);
  bumpStats(selected.length).catch(() => {});
  void recordHistory(selected);
}

/** One history record per swap, written in sequence: each write reads the
 *  whole list first, so concurrent writes would keep only the last one. */
async function recordHistory(selected: typeof findings): Promise<void> {
  for (const f of selected) {
    await addRedactionRecord({
      pageUrl: location.origin,
      category: labelFor(f.match.type),
      redactedValue: f.replacement,
      timestamp: Date.now(),
      source: 'typed',
    }).catch(() => {});
  }
}

function restoreDraft(): void {
  writeDraft(restoreWithPairs(draft.value, restorePairs()));
}

/** How many vault replacements the text currently contains. */
function protectedCount(text: string): number {
  let n = 0;
  for (const replacement of vault.keys()) if (containsReplacement(text, replacement)) n++;
  return n;
}

// ── Render ────────────────────────────────────────────────────────────────────

/** Highlight-only match type for a value already swapped in. */
const PROTECTED = 'SETHER_PROTECTED';

/** Spans of already-swapped values in the draft, for the purple highlight. */
function protectedSpans(text: string): Match[] {
  const out: Match[] = [];
  for (const replacement of vault.keys()) {
    if (!replacement) continue;
    for (let i = text.indexOf(replacement); i >= 0; i = text.indexOf(replacement, i + replacement.length)) {
      out.push({ type: PROTECTED, value: replacement, start: i, end: i + replacement.length });
    }
  }
  return out;
}

function renderHighlight(text: string): void {
  const spans = [...findings.map((f) => f.match), ...protectedSpans(text)];
  const nodes: Node[] = segmentsFor(text, spans).map((s) => {
    if (!s.match) return document.createTextNode(s.text);
    return el('mark', s.match.type === PROTECTED ? 'safe' : 'pii', s.text);
  });
  // A trailing newline needs something after it, or the layer is a line short.
  nodes.push(document.createTextNode('\n'));
  highlight.replaceChildren(...nodes);
  highlight.scrollTop = draft.scrollTop;
}

function renderStatus(text: string): void {
  const parts: HTMLElement[] = [];
  const n = findings.length;
  if (n > 0) {
    parts.push(el('span', 'alert', n === 1 ? translate('itemsToScrubOne') : translate('itemsToScrub', String(n))));
  }
  const safe = protectedCount(text);
  if (safe > 0) parts.push(el('span', 'safe', translate('composerProtected', String(safe))));
  else if (n === 0 && text.trim()) parts.push(el('span', 'ok', translate('nothingDetected')));
  statusEl.replaceChildren(...parts);
  editorBar.hidden = !text;
}

function findingRow(f: (typeof findings)[number]): HTMLLIElement {
  const row = el('li', 'match-row');
  const info = el('div', 'match-info');
  const meta = el('div', 'match-meta');
  meta.append(el('span', f.decoy ? 'match-dot decoy' : 'match-dot'), el('span', 'match-cat', categoryText(f.match.type)));
  const preview = el('div', 'match-preview');
  preview.append(el('span', 'match-orig', f.match.value), el('span', 'match-arrow', '→'), el('span', 'match-masked', f.replacement));
  info.append(meta, preview);

  const actions = el('div', 'match-actions');
  const accept = el('button', 'match-accept', '✓');
  accept.type = 'button';
  accept.title = translate('accept');
  accept.setAttribute('aria-label', translate('accept'));
  accept.addEventListener('click', () => void protect([f]));
  const dismiss = el('button', 'match-dismiss', '×');
  dismiss.type = 'button';
  dismiss.title = translate('dismiss');
  dismiss.setAttribute('aria-label', translate('dismiss'));
  dismiss.addEventListener('click', () => {
    dismissed.add(keyOf(f.match));
    render();
  });
  actions.append(accept, dismiss);
  row.append(info, actions);
  return row;
}

/** The draft text the current findings were computed from. */
let renderedText = '';

/** Findings carry offsets into the text they came from, and the detector pass
 *  is debounced. A click that lands first (a double-click on Scrub all, Copy
 *  right after a paste) re-renders instead of acting on the old text: scrub
 *  stops there, Copy and Add go on with the heads-up up to date. */
function findingsAreCurrent(): boolean {
  if (draft.value === renderedText) return true;
  render();
  return false;
}

/** Re-detect and redraw everything that depends on the draft. */
function render(): void {
  const text = draft.value;
  renderedText = text;
  if (decoyGrant && !text.trim()) {
    // Cleared: the next prompt takes its own free decoy.
    decoyGrant = false;
    syncAliasMode();
    renderTryTags();
    renderMode();
  }
  const fresh = detect(text)
    .filter((m) => !isApplied(m.value) && !straddlesAppliedLabel(text, m, isApplied) && !dismissed.has(keyOf(m)))
    .sort((a, b) => a.start - b.start);
  // Number only the values that will show a label (see labelledItems).
  const labels = labelPlan(
    labelledItems(fresh, (m) => !termForType(m.type) && !aliasMode, termMask, (mask) => vault.get(mask)?.original),
    text,
  );
  const masked = new Map<string, string>();
  findings = fresh.map((match) => ({ match, ...plan(match, labels, masked) }));

  renderHighlight(text);
  renderStatus(text);
  findingsEl.replaceChildren(...findings.map(findingRow));

  protectBtn.hidden = findings.length === 0;
  protectBtn.textContent = `${aliasMode ? translate('decoyAll') : translate('scrubPrompt')} (${findings.length})`;

  const restorable = protectedCount(text);
  restoreBtn.hidden = restorable === 0;
  restoreBtn.textContent = `↩ ${translate('restoreOriginals')} (${restorable})`;

  copyBtn.disabled = !text.trim();
  insertBtn.disabled = !text.trim();
  if (warnedFor !== null && warnedFor !== text) {
    warnedFor = null;
    hideNotice();
  }
}

function renderMode(): void {
  document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
    const active = (btn.dataset.mode === 'decoy') === aliasMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
  });
}

/** Swap the pasted reply's labels, decoys and masks back to the real values. */
function renderReply(): void {
  const text = replyIn.value;
  const count = text.trim() ? protectedCount(text) : 0;
  replyStatus.hidden = !text.trim();
  replyStatus.textContent = count > 0 ? translate('composerReplyRestored', String(count)) : translate('nothingToRestore');
  replyOut.hidden = count === 0;
  copyRealBtn.hidden = count === 0;
  replyOut.textContent = count > 0 ? restoreWithPairs(text, restorePairs()) : '';
}

// ── Notices ───────────────────────────────────────────────────────────────────

let noticeTimer: ReturnType<typeof setTimeout> | undefined;
/** Stops the countdown of the card in the notice, if one is there. */
let stopNoticeCard: (() => void) | undefined;

/** A Pro feature's free use is spent: the countdown card, until dismissed. */
function showWaitCard(feature: ProFeature): void {
  clearTimeout(noticeTimer);
  stopNoticeCard?.();
  const card = waitCard({
    feature,
    view: tries[feature],
    t: translate,
    lang: uiLanguage(),
    live: false, // #notice is the live region
    onTrial: () => openProPage('account'),
    onDismiss: hideNotice,
  });
  stopNoticeCard = card.stop;
  noticeEl.replaceChildren(card.el);
  noticeEl.className = 'notice notice-card';
  noticeEl.hidden = false;
  noticeEl.scrollIntoView({ block: 'nearest' });
}

function showNotice(text: string, tone: 'warn' | 'ok' | 'info', sticky = false): void {
  clearTimeout(noticeTimer);
  stopNoticeCard?.();
  stopNoticeCard = undefined;
  noticeEl.textContent = text;
  noticeEl.className = tone === 'info' ? 'notice' : `notice ${tone}`;
  noticeEl.hidden = false;
  if (!sticky) noticeTimer = setTimeout(hideNotice, 4000);
}

function hideNotice(): void {
  stopNoticeCard?.();
  stopNoticeCard = undefined;
  noticeEl.hidden = true;
}

/** Hold the first Copy / Add while findings remain; the second goes through. */
function passesHeadsUp(): boolean {
  if (findings.length === 0 || warnedFor === draft.value) return true;
  warnedFor = draft.value;
  showNotice(translate('composerStillSensitive', String(findings.length)), 'warn', true);
  return false;
}

// ── Actions ───────────────────────────────────────────────────────────────────

async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showNotice(done, 'ok');
  } catch {
    showNotice(translate('copyFailed'), 'warn');
  }
}

async function copyPrompt(): Promise<void> {
  findingsAreCurrent();
  if (!draft.value.trim() || !passesHeadsUp()) return;
  await copyText(draft.value, translate('composerCopied'));
}

const INSERT_ERRORS: Record<string, string> = {
  'site-not-enabled': 'composerSiteOff',
  'no-editor': 'composerNoEditor',
};

/** Add the prompt to the chat box of the tab this panel sits beside. */
async function insertPrompt(): Promise<void> {
  findingsAreCurrent();
  if (!draft.value.trim() || !passesHeadsUp()) return;
  // The page re-reads the vault before inserting; make sure ours is in it.
  await saveSessionVault(vault);
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined) throw new Error('no tab');
    const res = (await chrome.tabs.sendMessage(tab.id, { action: 'composerInsert', text: draft.value })) as
      | InsertResponse
      | undefined;
    if (res?.ok) {
      showNotice(translate('composerInserted'), 'ok');
      return;
    }
    showNotice(translate(INSERT_ERRORS[res?.reason ?? ''] ?? 'composerNoPage'), 'warn');
  } catch {
    // No content script there: a browser page, the Web Store, or a tab
    // opened before the extension was installed or updated.
    showNotice(translate('composerNoPage'), 'warn');
  }
}

async function setMode(decoy: boolean): Promise<void> {
  if (decoy && !decoysAvailable()) {
    showWaitCard('decoy');
    return;
  }
  if (decoy === aliasMode && decoy === aliasModeSetting) return;
  setAliasMode(decoy);
  renderMode();
  render();
  try {
    const s = await getSettings();
    await setSettings({ ...s, aliasMode: decoy });
  } catch { /* storage unavailable: mode applies to this page only */ }
}

/** Add text sent from a page (right-click → Open in composer) to the draft.
 *  Serialised: boot and the storage listener can both see the same message,
 *  and two overlapping read-then-clear passes would add it twice. */
let inbox: Promise<void> = Promise.resolve();
/** The window this composer lives in: text right-clicked in another window
 *  is for the composer there. */
let ownWindowId: number | undefined;
function drainInbox(): Promise<void> {
  inbox = inbox.then(async () => {
    const incoming = await takeComposerInbox(ownWindowId);
    if (incoming.trim()) writeDraft(appendPrompt(draft.value, incoming));
  });
  return inbox;
}

// ── Images and documents ──────────────────────────────────────────────────────

/** Covers for findings on an image or PDF page, planned the way Scrub all
 *  would replace them in a prompt: labels in reading order, watchlist actions
 *  honoured, never a label already on this file (`taken`). A [redacted-N]
 *  placeholder becomes a black box: a picture has nothing to restore it from. */
function planFileCovers(items: { type: string; value: string }[], taken: ReadonlySet<string>): Planned[] {
  const matches: Match[] = items.map((it, i) => ({ type: it.type, value: it.value, start: i, end: i + 1 }));
  const labels = labelPlan(
    labelledItems(matches, (m) => !termForType(m.type) && !aliasMode, termMask, (mask) => vault.get(mask)?.original),
    [...taken].join('\n'),
  );
  const masked = new Map<string, string>();
  return matches.map((m) => {
    const p = plan(m, labels, masked);
    if (/^\[redacted-\d+\]$/.test(p.replacement)) return { action: 'redact', replacement: '' };
    return { action: p.decoy ? 'decoy' : 'label', replacement: p.replacement };
  });
}

/** Record what a cleaned file carries out, like a scrub: the vault (so the
 *  reply restores), stats and the redaction history. */
async function commitFile(items: CommitItem[]): Promise<void> {
  for (const it of items) record(it.value, it.replacement, it.type, it.decoy);
  await saveSessionVault(vault);
  if (items.length) {
    bumpStats(items.length).catch(() => {});
    for (const it of items) {
      await addRedactionRecord({
        pageUrl: location.origin,
        category: labelFor(it.type),
        redactedValue: it.replacement,
        timestamp: Date.now(),
        source: 'paste',
      }).catch(() => {});
    }
  }
}

/** Put a cleaned file into the chat box of the tab beside the panel. */
async function insertFile(blob: Blob, name: string): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined) throw new Error('no tab');
    const data = await blobToBase64(blob);
    const res = (await chrome.tabs.sendMessage(tab.id, {
      action: 'composerInsertFile',
      name,
      type: blob.type,
      data,
    })) as InsertResponse | undefined;
    if (res?.ok) {
      showNotice(translate('composerInserted'), 'ok');
      return;
    }
    showNotice(translate(INSERT_ERRORS[res?.reason ?? ''] ?? 'composerNoPage'), 'warn');
  } catch {
    showNotice(translate('composerNoPage'), 'warn');
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const fileView = new FileView(byId<HTMLElement>('fileView'), {
  detect: (text) =>
    detect(text).filter((m) => !isApplied(m.value) && !straddlesAppliedLabel(text, m, isApplied) && !dismissed.has(keyOf(m))),
  plan: planFileCovers,
  labelFor: (item, taken) =>
    planLabels([item], (o) => existingLabel(vault, o), (l) => vault.has(l) || taken.has(l)).get(item.value) ?? '',
  decoyFor: (item) => aliasVault.aliasFor(termForType(item.type) ? aliasTypeFor(item.value) : item.type, item.value),
  typeOf: aliasTypeFor,
  category: categoryText,
  commit: commitFile,
  insertFile,
  toDraft: (text) => {
    if (text.trim()) writeDraft(appendPrompt(draft.value, text));
  },
  notice: (text, tone) => showNotice(text, tone),
  t: translate,
  close: () => {
    promptView.hidden = false;
    draft.focus();
  },
});

/** Open an attached, dropped or pasted file: images and PDFs in the file
 *  view, Office and text files as text in the prompt box. One at a time.
 *  Without Pro each file takes a free use only after Sether can open it; a
 *  password or failed read costs nothing. A file held on a chat page
 *  (`counted`) took its use there. */
async function openFiles(files: readonly File[], counted = false): Promise<void> {
  const file = files[0];
  if (!file) return;
  const kind = fileKind(file);
  if (!kind) {
    showNotice(translate('fileUnsupported'), 'warn');
    return;
  }
  const limit = maxBytes(kind);
  if (file.size > limit) {
    showNotice(translate('fileTooBig', String(Math.round(limit / (1024 * 1024)))), 'warn');
    return;
  }
  if (files.length > 1) showNotice(translate('fileOneAtATime', file.name), 'info');
  // Spent: refuse before opening the view. Ready: open first so a password or
  // failed read costs nothing; then take the use (another tab may have spent it).
  if (!counted && !proActive && !tries.files.ready) {
    showWaitCard('files');
    return;
  }
  const takeUse = async (): Promise<boolean> => {
    if (counted || proActive) return true;
    return claimFeature('files');
  };
  if (kind === 'image' || kind === 'pdf') {
    promptView.hidden = true;
    const opened = await fileView.open(file, kind);
    if (!opened) return;
    if (!(await takeUse())) {
      fileView.close();
      return;
    }
    return;
  }
  try {
    const text = (await fileText(file, kind)).trim();
    if (!text) {
      showNotice(translate('fileNoText', file.name), 'info');
      return;
    }
    if (!(await takeUse())) return;
    if (fileView.isOpen) fileView.close();
    writeDraft(appendPrompt(draft.value, text));
    showNotice(translate('fileTextAdded', file.name), 'ok');
  } catch {
    showNotice(translate('fileFailed'), 'warn');
  }
}

/** A file held on a chat page ("Clean it in Composer"): the page keeps the
 *  file; this asks that tab for it once, if it was for this window. */
async function takeHeldFile(): Promise<void> {
  const v = await chrome.storage.session.get(FILE_PENDING_KEY).catch(() => ({}) as Record<string, unknown>);
  const pending = (v as Record<string, { tabId?: number; windowId?: number; at?: number } | undefined>)[FILE_PENDING_KEY];
  if (!pending || typeof pending.tabId !== 'number') return;
  if (ownWindowId !== undefined && pending.windowId !== undefined && pending.windowId !== ownWindowId) return;
  await chrome.storage.session.remove(FILE_PENDING_KEY).catch(() => {});
  if (Date.now() - (pending.at ?? 0) > 120_000) return;
  try {
    const held = (await chrome.tabs.sendMessage(pending.tabId, { action: 'takeHeldFile' })) as
      | { name?: string; type?: string; data?: string }
      | undefined;
    if (!held?.data || !held.name) return;
    const bytes = Uint8Array.from(atob(held.data), (c) => c.charCodeAt(0));
    await openFiles([new File([bytes], held.name, { type: held.type ?? '' })], true);
  } catch {
    showNotice(translate('composerNoPage'), 'warn');
  }
}

/** Files carried by a paste or drop, if any. */
function filesOf(data: DataTransfer | null): File[] {
  return data ? Array.from(data.files) : [];
}

// ── Wiring ────────────────────────────────────────────────────────────────────

function debounce(fn: () => void, ms: number): () => void {
  let t: ReturnType<typeof setTimeout> | undefined;
  return () => {
    clearTimeout(t);
    t = setTimeout(fn, ms);
  };
}

const saveDraftSoon = debounce(() => void setComposerDraft(draft.value), 300);
const renderSoon = debounce(render, 120);

function wire(): void {
  draft.addEventListener('input', () => {
    // Highlights must track every keystroke or they drift off the text; the
    // detector pass itself is debounced.
    renderHighlight(draft.value);
    renderSoon();
    saveDraftSoon();
  });
  draft.addEventListener('scroll', () => {
    highlight.scrollTop = draft.scrollTop;
  });
  new ResizeObserver(() => {
    highlight.style.height = `${draft.offsetHeight}px`;
  }).observe(draft);

  // Buttons move the moment one acts (a scrubbed row goes, Restore slides up
  // into its place), so the second click of a double-click lands on something
  // the user never aimed at: undoing the scrub, dismissing another finding,
  // or passing the Copy heads-up. Only the first click of a double-click acts.
  document.addEventListener(
    'click',
    (e) => {
      if (e.detail > 1 && (e.target as Element | null)?.closest?.('button')) e.stopPropagation();
    },
    true,
  );
  document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => void setMode(btn.dataset.mode === 'decoy'));
  });
  protectBtn.addEventListener('click', () => void protect(findings));
  restoreBtn.addEventListener('click', restoreDraft);
  clearBtn.addEventListener('click', () => {
    dismissed.clear();
    writeDraft('');
  });
  copyBtn.addEventListener('click', () => void copyPrompt());
  insertBtn.addEventListener('click', () => void insertPrompt());
  replyIn.addEventListener('input', renderReply);

  attachBtn.addEventListener('click', () => fileIn.click());
  fileIn.addEventListener('change', () => {
    const files = Array.from(fileIn.files ?? []);
    fileIn.value = '';
    void openFiles(files);
  });
  // A screenshot pasted into the prompt box opens as a file, not as nothing.
  draft.addEventListener('paste', (e) => {
    const files = filesOf(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void openFiles(files);
  });
  // Dropping a file anywhere on the panel opens it (instead of Chrome
  // navigating the panel to the file).
  document.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    document.body.classList.add('drop-target');
  });
  document.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null) document.body.classList.remove('drop-target');
  });
  document.addEventListener('drop', (e) => {
    document.body.classList.remove('drop-target');
    const files = filesOf(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    void openFiles(files);
  });
  copyRealBtn.addEventListener('click', () => void copyText(replyOut.textContent ?? '', translate('copiedRealValues')));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes[VAULT_KEY]) {
      void hydrateVault().then(() => {
        render();
        renderReply();
      });
    }
    if (area === 'session' && changes[INBOX_KEY]?.newValue) void drainInbox();
    if (area === 'session' && changes[FILE_PENDING_KEY]?.newValue) void takeHeldFile();
    if (area !== 'local') return;
    if (changes.settings) {
      setAliasMode(changes.settings.newValue?.aliasMode ?? false);
      renderMode();
      void loadTranslations().then(() => {
        applyStaticTranslations();
        render();
        renderReply();
      });
    }
    if (changes.customRules) void getCustomRules().then((rules) => { applyCustomRules(rules); render(); });
    if (changes.customTerms) void getCustomTerms().then((terms) => { applyCustomTerms(terms); render(); });
  });
}

async function boot(): Promise<void> {
  await loadTranslations();
  // Before anything opens: a file held for this Composer needs to know.
  proActive = (await getProView()).active;
  tries = await getTries();
  const style = document.createElement('style');
  style.textContent = TRIES_CSS;
  document.head.append(style);
  applyStaticTranslations();
  try {
    setAliasMode((await getSettings()).aliasMode ?? false);
    applyCustomRules(await getCustomRules());
    applyCustomTerms(await getCustomTerms());
  } catch { /* storage unavailable: built-in detectors, mask mode */ }
  await hydrateVault();

  // "Add to chat box" targets the tab beside the side panel. Opened as a tab
  // itself, the active tab is this page, so there is nothing to add to.
  try {
    const inTab = (await chrome.tabs.getCurrent()) !== undefined;
    insertBtn.hidden = inTab;
    document.querySelectorAll<HTMLButtonElement>('.file-insert').forEach((b) => {
      b.hidden = inTab;
    });
  } catch { /* assume side panel */ }

  try {
    ownWindowId = (await chrome.windows.getCurrent()).id;
  } catch { /* no windows API: take whatever arrives */ }

  wire();
  watchPro((view) => {
    if (view.active === proActive) return;
    proActive = view.active;
    applyTries(tries);
  });
  watchTries(applyTries);
  draft.value = await getComposerDraft();
  renderMode();
  render();
  await drainInbox();
  await takeHeldFile();
  draft.focus();
}

void boot();

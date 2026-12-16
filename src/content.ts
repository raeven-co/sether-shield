// Sether Shield — content script.
//
// Universal PII protection — works on any editable field on any site
// (the Grammarly pattern). Detects sensitive data as you type or paste,
// shows the shield pill + panel, and offers inline redaction.
//
// Key capabilities added in v0.3:
//  • Universal field detection — <all_urls> injection, generic selectors
//  • Paste tracking (F1) — distinguishes paste-sourced vs typed content
//  • AI Response Guard (F3) — scans AI replies for echoed pasted PII
//  • Shield Score events (F4) — fires exposure events on paste/scrub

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
import { AliasVault, suggestAliases } from '@raeven-co/sether/browser';
import { flexPattern, containsReplacement, replaceWholeValue, restoreWithPairs } from './restore-utils.js';
import { appendPrompt } from './composer-core.js';
import { existingLabel, isNumberedLabel, labelledItems, planLabels, straddlesAppliedLabel } from './labels.js';
import { FileGate, type Hold } from './file-gate.js';
import { getProView, openProPage, watchPro } from './pro-client.js';
import type { ProFeature } from './pro-shared.js';
import { claimTry, getTries, watchTries } from './tries-client.js';
import { tryViewsOf, type TryViews } from './tries.js';
import { TRIES_CSS, readyWhen, tryTag, useNote, waitCard } from './tries-ui.js';
import type { InsertResponse } from './types.js';
import {
  isSiteEnabled,
  bumpStats,
  addRedactionRecord,
  loadTranslations,
  translate,
  builtinNameKey,
  getCustomRules,
  getCustomTerms,
  getSettings,
  setSettings,
  uiLanguage,
  loadSessionVault,
  saveSessionVault,
  VAULT_KEY,
} from './storage.js';

// ── Constants ─────────────────────────────────────────────────────────────────

/**
 * Universal editor selectors, ordered generic-first.
 * Generic selectors are first so they match any site; AI-specific IDs are
 * checked last as high-priority hints on supported platforms.
 */
const EDITOR_SELECTORS = [
  'textarea:not([type="hidden"]):not([readonly])',
  'input[type="text"]:not([readonly]):not([type="hidden"])',
  'input[type="search"]:not([readonly])',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  // AI-platform-specific (checked after generic for priority)
  '#prompt-textarea',
  'div.ProseMirror[contenteditable="true"]',
  'div[contenteditable="true"][translate="no"]',
  'rich-textarea .ql-editor',
  'textarea[data-id]',
];

/**
 * Selectors for AI chat response containers — used by F3 (Response Guard).
 * Only relevant on supported chat UIs; detection runs separately on these.
 */
const AI_RESPONSE_SELECTORS = [
  // ChatGPT. Since 2026-10 turns carry data-content-search-unit-key
  // ("fallback-turn-1:1:assistant") and the two older markers are gone.
  '[data-content-search-unit-key$=":assistant"]',
  'div[data-message-author-role="assistant"]',
  '.markdown.prose',
  // Claude. The 2026-10 transcript redesign dropped the font-claude-* classes;
  // a finished reply is the element itself, marked when streaming ends.
  '[data-testid="assistant-message"][data-is-streaming="false"]',
  // Gemini. message-content holds the answer inside model-response
  // (reported live 2026-09); the older containers stay as fallbacks.
  'model-response message-content',
  'model-response .response-content',
  '.model-response-text',
];

const REPLY_SELECTOR = AI_RESPONSE_SELECTORS.join(', ');
const USER_TURN_SELECTOR = '[data-message-author-role="user"], [data-content-search-unit-key$=":user"]';

// ── i18n fallback dictionary ───────────────────────────────────────────────────

const FALLBACK: Record<string, string> = {
  accept: 'Accept',
  reject: 'Reject',
  dismiss: 'Dismiss',
  localPrivacy: '100% local, nothing leaves your browser.',
  pausedMessage: 'Paused. Turn it back on from the toolbar icon.',
  nothingDetected: 'Nothing sensitive detected',
  keepTyping: "Keep typing, I'll flag emails, phone numbers, cards, secrets and more before you send.",
  scrubPrompt: 'Scrub all',
  headsUp: 'Your prompt still has $1 sensitive item(s). Send again to send it anyway.',
  maskMode: 'Mask',
  decoyMode: 'Decoy',
  decoyAll: 'Swap all for decoys',
  restoreOriginals: 'Restore originals',
  pickDecoy: 'Pick a decoy',
  useDecoy: 'Use this decoy',
  moreDecoys: 'More',
  decoysInReply: 'Your decoys appeared in this reply',
  labelsInReply: 'Your labels appeared in this reply',
  replacementsInReply: 'Your labels and decoys appeared in this reply',
  copyRealValues: 'Copy reply with real values',
  copiedRealValues: 'Copied with real values',
  copyFailed: 'Copy failed',
  responseGuardIntro: 'Review this AI reply before copying it anywhere.',
  showRealValues: 'Show real values in this reply',
  replyRestoreOptions: 'Restore options for reply $1',
  restoredInReply: 'Restored $1 value(s) in the reply',
  nothingToRestore: 'Nothing to restore here',
  replyRestoreLater: 'Closed. You can still restore this reply from the Shield button.',
  selectionScrubbed: 'Replaced with $1',
  selectionNotEditable: 'Select text inside the prompt box first',
  watchlistApplied: 'Watchlist updated',
  composerOpen: 'Open Composer',
};

/** Get an i18n message, falling back to English hardcoded strings. */
function msg(key: string, ...subs: string[]): string {
  const result = translate(key, ...subs);
  if (result !== key) return result;
  
  let fallback = FALLBACK[key] ?? key;
  subs.forEach((s, i) => {
    fallback = fallback.replace(`$${i + 1}`, s);
  });
  return fallback;
}

/** On-screen category for a match type. labelFor() stays English: it names
 *  scrub placeholders and is what redaction history stores. */
function categoryText(type: string): string {
  const label = labelFor(type);
  const key = categoryKey(label) ?? builtinNameKey(label);
  return key ? msg(key) : label;
}

// ── State ─────────────────────────────────────────────────────────────────────

let globalEnabled = true;
let siteEnabled = true;
let autoRedactEnabled = false;
/** "Check images and files" (beta, off by default): hold files on their way into a chat. */
let checkFilesEnabled = false;
let fileGate: FileGate | null = null;
let currentMatches: Match[] = [];

/** Replacement strategy: false = mask ("e•••@g•••.com"), true = decoy mode.
 *  The one in effect: decoys need Pro or a free use (see decoysAvailable). */
let aliasMode = false;
/** Decoy mode as chosen in the popup or the panel, kept while no decoy is
 *  available so decoys come back with Pro or the next free use. */
let aliasModeSetting = false;
/** A valid Sether Pro trial or paid pass is in this browser (asked of the
 *  background worker, which checks it; see pro-client.ts). */
let proActive = false;
/** Free uses of the Pro features left on this device (see tries.ts). */
let tries: TryViews = tryViewsOf(undefined);
/** The chat box whose current prompt already took a free decoy use. One use
 *  covers one prompt: it ends when that box is sent or cleared. */
let decoyGrantEl: HTMLElement | null = null;
/** A decoy use being asked for, so a second click waits on the same answer. */
let decoyClaim: { el: HTMLElement; pending: Promise<boolean> } | null = null;

/** A free decoy use was taken for the prompt in the box being worked in. */
function hasDecoyGrant(): boolean {
  return decoyGrantEl !== null && decoyGrantEl === lastEditor;
}

function decoysAvailable(): boolean {
  return proActive || hasDecoyGrant() || tries.decoy.ready;
}

function syncAliasMode(): void {
  aliasMode = aliasModeSetting && decoysAvailable();
}

function setAliasMode(setting: boolean): void {
  aliasModeSetting = setting;
  syncAliasMode();
}

/** A watchlist term's action as it runs now: with no decoy available a decoy
 *  term masks, so the term still never goes out in clear. */
function actionOf(term: { action?: string }): string | undefined {
  return term.action === 'decoy' && !decoysAvailable() ? 'mask' : term.action;
}

/** Use a Pro feature once: Pro is never counted, Free takes a free use. With
 *  none left, the card says when the next one is ready (unless `card` is
 *  false: the file hold says it in the panel). */
async function claimFeature(feature: ProFeature, onGranted?: () => void, card = true): Promise<boolean> {
  const res = await claimTry(feature);
  tries = res.tries;
  if (res.ok) onGranted?.();
  syncAliasMode();
  shieldUI?.redraw();
  if (!res.ok) {
    if (card) showWaitCard(feature);
    return false;
  }
  const note = useNote(feature, res, msg);
  if (note) shieldUI?.toastText(note);
  return true;
}

/** Decoys for the prompt in `el`: free under Pro, else one free use for the
 *  whole prompt, however many values it swaps. */
function claimDecoy(el: HTMLElement): Promise<boolean> {
  if (proActive || decoyGrantEl === el) return Promise.resolve(true);
  // A double click asks twice before the first answer: one use, one answer.
  if (decoyClaim?.el === el) return decoyClaim.pending;
  const granted = (): void => {
    decoyGrantEl = el;
    lastEditor = el; // the box being protected is the one being worked in
  };
  const pending = claimFeature('decoy', granted).finally(() => {
    if (decoyClaim?.pending === pending) decoyClaim = null;
  });
  decoyClaim = { el, pending };
  return pending;
}

/** The prompt that took a free decoy was sent or cleared: the next one takes its own. */
function releaseSentGrant(): void {
  if (!decoyGrantEl || (decoyGrantEl.isConnected && getText(decoyGrantEl).trim())) return;
  decoyGrantEl = null;
  syncAliasMode();
}

/** The tag beside a decoy control without Pro ("3 free", "⏳ 23h 59m"), or null. */
function decoyTag(): string | null {
  return proActive || hasDecoyGrant() ? null : tryTag(tries.decoy, msg, uiLanguage());
}

/**
 * Session vault: original ↔ replacement for everything we swapped out this
 * tab session (decoys AND masks). Lives in content-script memory ONLY — never
 * chrome.storage, never disk. Powers "Restore originals" and the response
 * guard's "copy reply with real values".
 */
const aliasVault = new AliasVault();

/** matchKey → decoy the user picked from the suggestion chips. */
const chosenDecoys = new Map<string, string>();

/** matchKey → cached decoy suggestions so re-renders don't reshuffle. */
const suggestionCache = new Map<string, string[]>();

/** Which match row has its suggestion chips expanded (null = none). */
let expandedSuggestKey: string | null = null;

/** Session-scoped dismissed suggestions. Key = `type:value`. */
const dismissedKeys = new Set<string>();

function addDismissedKey(key: string): void {
  dismissedKeys.add(key);
  if (dismissedKeys.size > 500) {
    const oldest = dismissedKeys.values().next().value;
    if (oldest !== undefined) dismissedKeys.delete(oldest);
  }
}

/**
 * F1: Paste tracking.
 * Stores the text content of the most recent paste event per element.
 * Key = element (WeakMap so GC handles removed nodes).
 * Value = Set of pasted text fragments (trimmed) — cleared on page unload.
 */
const pasteFragments = new WeakMap<HTMLElement, Set<string>>();

/**
 * F3: AI Response Guard.
 * Session-scoped set of PII values that arrived via paste in this session.
 * Used to detect "echoed" PII in AI replies (paste-sourced → reflected back).
 */
const pastedPIIValues = new Set<string>();

function addPastedPIIValue(val: string): void {
  pastedPIIValues.add(val);
  if (pastedPIIValues.size > 1000) {
    const oldest = pastedPIIValues.values().next().value;
    if (oldest !== undefined) pastedPIIValues.delete(oldest);
  }
}

/**
 * F3: Session-scoped dismissed response guard alerts.
 * Key = `type:value`. Reset on page reload.
 */
const responseGuardDismissed = new Set<string>();

function addResponseGuardDismissed(key: string): void {
  responseGuardDismissed.add(key);
  if (responseGuardDismissed.size > 500) {
    const oldest = responseGuardDismissed.values().next().value;
    if (oldest !== undefined) responseGuardDismissed.delete(oldest);
  }
}

// UI instances
let shieldUI: ShieldUI | undefined;

/** True once the shield is live on this origin (allowlisted + listeners attached).
 *  Flipped by activate() / deactivate(), which are both idempotent. */
let activated = false;

// Cleanup references for context invalidation
let onInputDebounced: ((...args: any[]) => void) | undefined;
let onInputRaw: ((...args: any[]) => void) | undefined;
let onFocusInDebounced: ((...args: any[]) => void) | undefined;
let onPasteHandler: ((e: ClipboardEvent) => void) | undefined;
let scanIntervalId: ReturnType<typeof setInterval> | undefined;
let autoRedactTimeoutId: ReturnType<typeof setTimeout> | undefined;
let responseGuardObserver: MutationObserver | undefined;

// ── Utility Functions ─────────────────────────────────────────────────────────

function matchKey(m: Match): string {
  return `${m.type}:${m.value}`;
}

/**
 * Every replacement actually written into a page this session:
 * replacement → { original, type }. First writer wins (a later identical mask
 * for a different original stays unrestorable rather than mis-restoring).
 * Unlike the vault, entries here are never re-pointed, so a decoy that was
 * applied and later superseded by a new pick still restores correctly.
 *
 * Mirrored into chrome.storage.session (memory-only, never disk) so restore
 * still works after a tab reload or SPA navigation — the reply usually arrives
 * long after the scrub, and before this mirror existed a refresh in between
 * stranded every decoy already sent.
 */
const replacementLog = new Map<string, { original: string; type: string; decoy: boolean }>();

/** Debounced write-through of replacementLog to chrome.storage.session. */
let vaultSaveTimer: ReturnType<typeof setTimeout> | undefined;
function persistVault(): void {
  clearTimeout(vaultSaveTimer);
  vaultSaveTimer = setTimeout(() => {
    saveSessionVault(replacementLog).catch(() => {});
  }, 200);
}

/** Hydrate the in-page vault from the session mirror (called once at boot). */
async function hydrateVault(): Promise<void> {
  try {
    const stored = await loadSessionVault();
    for (const [replacement, e] of stored) {
      if (!replacementLog.has(replacement)) {
        replacementLog.set(replacement, e);
        if (e.decoy) aliasVault.set(e.original, replacement, e.type);
      }
    }
  } catch {
    /* memory-only mode */
  }
}

/**
 * Values we already swapped in are not PII — a decoy email is detector-visible
 * by design, and re-flagging it would loop the suggestion UI forever.
 */
function isAppliedReplacement(value: string): boolean {
  return replacementLog.has(value) || aliasVault.originalOf(value) !== undefined;
}

/** Detections that are still real PII: not one of our replacements, and not
 *  a fragment of a label we applied (labels carry digits, see labels.ts). */
function freshMatches(text: string): Match[] {
  return detect(text).filter(
    (m) => !isAppliedReplacement(m.value) && !straddlesAppliedLabel(text, m, isAppliedReplacement),
  );
}

/** Numbered labels for these matches, planned in reading order so the first
 *  name in the prompt is [Name 1]. A value keeps its label all session. A
 *  label already in `text` counts as taken even when the vault has forgotten
 *  it (pasted from an earlier session), or restore would turn both into one. */
function labelPlan(matches: readonly Match[], text = ''): Map<string, string> {
  const ordered = [...matches].sort((a, b) => a.start - b.start);
  return planLabels(
    ordered,
    (original) => existingLabel(replacementLog, original),
    (label) => replacementLog.has(label) || text.includes(label),
  );
}

/** The decoy standing in for this match: the user's pick, else a stable
 *  generated one (same original always gets the same decoy this session). */
function decoyFor(m: Match): string {
  const chosen = chosenDecoys.get(matchKey(m));
  if (chosen) return chosen;
  const type = termForType(m.type) ? aliasTypeFor(m.value) : m.type;
  return aliasVault.aliasFor(type, m.value);
}

/** Sequence for unique `[redacted-N]` placeholders (restorable via the vault). */
let redactCounter = 0;
function nextRedactPlaceholder(): string {
  let p: string;
  do {
    redactCounter++;
    p = `[redacted-${redactCounter}]`;
  } while (replacementLog.has(p));
  return p;
}

/** A mask is shared by every value of the same shape ("j•••@g•••.com" for
 *  john@ and jane@). One that already stands for a different value (in the
 *  vault, or earlier in this `batch`) would restore as that value, so this
 *  value gets its numbered label instead. */
function uniqueMask(m: Match, mask: string, labels?: Map<string, string>, batch?: Map<string, string>): string {
  const owner = replacementLog.get(mask)?.original ?? batch?.get(mask);
  if (owner === undefined || owner === m.value) {
    batch?.set(mask, m.value);
    return mask;
  }
  return labels?.get(m.value) ?? labelPlan([m]).get(m.value) ?? mask;
}

/** The mask a watchlist "mask" term puts in for this match, else null. */
function termMask(m: Match): string | null {
  const term = termForType(m.type);
  if (!term || (term.replacement && term.replacement !== m.value)) return null;
  const action = actionOf(term);
  if (action === 'decoy' || action === 'redact') return null;
  return maskValue(m.value, m.type);
}

/** What scrubbing would insert for this match under the current mode.
 *  Watchlist terms carry their own per-file action, which overrides the
 *  global label/decoy mode — that is the contract of the imported file.
 *  For several matches at once use planReplacements, so each value gets its
 *  own number and the panel shows exactly what Scrub all inserts. */
function replacementFor(m: Match, labels?: Map<string, string>, batch?: Map<string, string>): string {
  const term = termForType(m.type);
  if (term) {
    if (term.replacement && term.replacement !== m.value) return term.replacement;
    const action = actionOf(term);
    if (action === 'decoy') return decoyFor(m);
    if (action === 'redact') return redactPlaceholderFor(m.value);
    return uniqueMask(m, maskValue(m.value, m.type), labels, batch);
  }
  if (aliasMode) return decoyFor(m);
  return (labels ?? labelPlan([m])).get(m.value) ?? maskValue(m.value, m.type);
}

/** What each match becomes when scrubbed together, decided once in reading
 *  order. The panel and Scrub all share it, so the preview is the result,
 *  and only values that really take a label get a number. */
function planReplacements(matches: readonly Match[], text: string): Map<Match, string> {
  const ordered = [...matches].sort((a, b) => a.start - b.start);
  const takesLabel = (m: Match): boolean => !termForType(m.type) && !aliasMode;
  const labels = labelPlan(
    labelledItems(ordered, takesLabel, termMask, (mask) => replacementLog.get(mask)?.original),
    text,
  );
  const batch = new Map<string, string>();
  return new Map(ordered.map((m) => [m, replacementFor(m, labels, batch)]));
}

/** Whether replacementFor(m) is a decoy rather than a mask or placeholder. */
function isDecoyReplacement(m: Match): boolean {
  const term = termForType(m.type);
  if (term) return actionOf(term) === 'decoy';
  return aliasMode;
}

/** Decoy suggestions for a match row, cached per session so re-renders are stable. */
function suggestionsFor(m: Match): string[] {
  const key = matchKey(m);
  let list = suggestionCache.get(key);
  if (!list || list.length === 0) {
    list = suggestAliases(m.type, m.value, 3);
    suggestionCache.set(key, list);
  }
  return list;
}

/** Record a replacement in the session vault + log so it can be restored later.
 *  Masks are made unique where they are made (uniqueMask); should two
 *  originals still meet one replacement, the first mapping wins.
 *  Only decoys enter aliasVault: it is what aliasFor() reads for the stable
 *  per-value decoy, so a mask or [redacted-N] stored there would be handed
 *  back as the "decoy" for that value for the rest of the session. */
function recordReplacement(original: string, replacement: string, type: string, decoy: boolean): void {
  if (original === replacement) return;
  if (!replacementLog.has(replacement)) replacementLog.set(replacement, { original, type, decoy });
  if (decoy) aliasVault.set(original, replacement, type);
  persistVault();
}

/** All restorable pairs, longest replacement first so substring replacements
 *  cannot clobber a longer one during substitution. */
function restorePairs(): [replacement: string, original: string][] {
  return [...replacementLog.entries()]
    .map(([replacement, e]) => [replacement, e.original] as [string, string])
    .sort((a, b) => b[0].length - a[0].length);
}

/** Swap every logged replacement in `text` back to its original value.
 *  Whitespace-tolerant so decoys reformatted by the AI's renderer restore too
 *  (see restore-utils.ts for the failure mode this prevents). */
function restoreText(text: string): string {
  return restoreWithPairs(text, restorePairs());
}

/**
 * After a value is replaced once, sweep any REMAINING occurrences of it in the
 * editor. Detection is anchor-based ("my name is Godfrey Lebo"), so a second
 * unanchored mention ("Regards, Godfrey Lebo") produces no match — but once
 * the user decided the value is sensitive, every occurrence is.
 */
function sweepRemaining(el: HTMLElement): void {
  if (replacementLog.size === 0) return;
  const text = getText(el);
  let swept = text;
  // Longest original first: "Godfrey Lebo" before a bare "Godfrey", or the
  // shorter one claims the first name and the surname goes out in clear.
  const sweep = [...replacementLog.entries()].sort((a, b) => b[1].original.length - a[1].original.length);
  for (const [replacement, e] of sweep) {
    if (e.original.length < 4) continue; // too short to sweep safely ("Al", "Bo")
    swept = replaceWholeValue(swept, e.original, replacement);
  }
  if (swept !== text) setText(el, swept);
}

function isEditor(el: HTMLElement): boolean {
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) {
    const t = el.type;
    return t === 'text' || t === 'search' || t === '' || !t;
  }
  const ce = el.getAttribute('contenteditable');
  return ce === 'true' || ce === '';
}

function isVisible(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  // visibility:hidden keeps a layout box (e.g. autosize mirror textareas).
  return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
}

function isInsideShield(el: Element | null): boolean {
  while (el) {
    if (el.id === 'sether-shield-host') return true;
    el = el.parentElement;
  }
  return false;
}

interface DOMPosition {
  node: Node;
  offset: number;
}

/** Block tags that start a new line in blockText(). */
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'OL', 'UL', 'TR', 'TD', 'TH', 'TABLE', 'PRE', 'BLOCKQUOTE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE',
]);

/** Element text with a line break at each block boundary. textContent runs
 *  list items together ("…555 7962.2. My name…"), which glued the next item's
 *  number onto a decoy phone and flagged the decoy as a leak. Tag-based, no
 *  getComputedStyle: the response guard runs this on every reply per mutation. */
// Inside a reply but not part of the answer: screen-reader labels ("ChatGPT
// said:", "Gemini said") and buttons. Left out of the text a user copies.
const NOT_REPLY_TEXT = '.sr-only, .cdk-visually-hidden, [aria-hidden="true"], button';

function blockText(el: HTMLElement, forCopy = false): string {
  let text = '';
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.nodeValue ?? '';
      return;
    }
    if (forCopy && node !== el && node instanceof Element && node.matches(NOT_REPLY_TEXT)) return;
    if (node.nodeName === 'BR') {
      text += '\n';
      return;
    }
    const block = BLOCK_TAGS.has(node.nodeName);
    if (block && text && !text.endsWith('\n')) text += '\n';
    node.childNodes.forEach(walk);
    if (block && text && !text.endsWith('\n')) text += '\n';
  };
  walk(el);
  return text;
}

function getDOMTextAndMap(el: HTMLElement): { text: string; map: DOMPosition[] } {
  let text = '';
  const map: DOMPosition[] = [];

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const val = node.nodeValue || '';
      for (let i = 0; i < val.length; i++) {
        map.push({ node, offset: i });
      }
      text += val;
    } else if (node.nodeName === 'BR') {
      map.push({ node, offset: 0 });
      text += '\n';
    } else {
      let isBlock = false;
      if (node instanceof HTMLElement) {
        const name = node.nodeName;
        if (name === 'P' || name === 'DIV' || name === 'LI' || name === 'TR') {
          isBlock = true;
        } else {
          try {
            const style = window.getComputedStyle(node);
            isBlock = style.display === 'block' || style.display === 'flex';
          } catch {}
        }
      }

      const needsNewlineBefore = isBlock && text.length > 0 && !text.endsWith('\n');
      if (needsNewlineBefore) {
        text += '\n';
        map.push({ node, offset: 0 });
      }

      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i];
        if (child) walk(child);
      }

      const needsNewlineAfter = isBlock && text.length > 0 && !text.endsWith('\n');
      if (needsNewlineAfter) {
        text += '\n';
        map.push({ node, offset: 0 });
      }
    }
  };

  walk(el);
  return { text, map };
}

function getText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value;
  // The walk closes the last block with a '\n' that is not content. Writing it
  // back through setText (restore, sweep) appended an empty paragraph to the
  // composer on every pass.
  return getDOMTextAndMap(el).text.replace(/\n$/, '');
}

/** Set text on an editor element, compatible with React/Vue/Angular controlled inputs. */
function setText(el: HTMLElement, text: string): boolean {
  try {
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      descriptor?.set?.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    // contenteditable — use execCommand for undo support
    el.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const ok = document.execCommand('insertText', false, text);
    if (!ok) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
    return true;
  } catch {
    return false;
  }
}

/** Replace a single match at a specific position. */
function replaceMatchInElement(el: HTMLElement, match: Match, replacement: string): boolean {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    const text = el.value;
    const actual = text.slice(match.start, match.end);
    if (actual !== match.value) return false; // stale match
    const newText = text.slice(0, match.start) + replacement + text.slice(match.end);
    return setText(el, newText);
  }

  // contenteditable element:
  const { text, map } = getDOMTextAndMap(el);
  const actual = text.slice(match.start, match.end);
  if (actual !== match.value) return false; // stale match

  // Get the DOM start and end positions
  const startPos = map[match.start];
  const endPos = map[match.end - 1];
  if (!startPos || !endPos) return false;

  try {
    el.focus();
    const range = document.createRange();
    
    range.setStart(startPos.node, startPos.offset);
    
    if (endPos.node.nodeType === Node.TEXT_NODE) {
      range.setEnd(endPos.node, endPos.offset + 1);
    } else {
      range.setEndAfter(endPos.node);
    }

    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }

    const tempDiv = document.createElement('div');
    const uEl = document.createElement('u');
    uEl.textContent = replacement;
    tempDiv.appendChild(uEl);
    const ok = document.execCommand('insertHTML', false, tempDiv.innerHTML);
    if (!ok) {
      document.execCommand('insertText', false, replacement);
    }
    if (!ok) {
      const newText = text.slice(0, match.start) + replacement + text.slice(match.end);
      el.textContent = newText;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
    return true;
  } catch (err) {
    console.error('[Sether] Failed to replace match in contenteditable:', err);
    return false;
  }
}

function debounce<Args extends unknown[]>(
  fn: (...args: Args) => void,
  ms: number
): (...args: Args) => void {
  let t: ReturnType<typeof setTimeout> | undefined;
  return (...args: Args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Shadow DOM Traversal ──────────────────────────────────────────────────────

/** The editor the user last worked in. Clicking a panel button moves focus
 *  into the shield, and the selector scan below would then return the first
 *  visible field on the page (a search box, say), not the composer the panel
 *  is describing. */
let lastEditor: HTMLElement | null = null;

/** Find the active editor element, chasing through shadow roots. */
function activeEditor(): HTMLElement | null {
  // Chase activeElement through shadow roots
  let el: Element | null = document.activeElement;
  while (el?.shadowRoot?.activeElement) {
    el = el.shadowRoot.activeElement;
  }
  if (el instanceof HTMLElement && isEditor(el) && isVisible(el) && !isInsideShield(el)) {
    lastEditor = el;
    return el;
  }
  if (lastEditor?.isConnected && isVisible(lastEditor)) return lastEditor;

  // Fallback: query selectors, including inside open shadow roots
  for (const sel of EDITOR_SELECTORS) {
    const found = querySelectorDeep<HTMLElement>(sel);
    if (found && isVisible(found) && !isInsideShield(found)) return found;
  }
  return null;
}

/** querySelector that traverses open shadow roots recursively. */
function querySelectorDeep<T extends Element>(selector: string): T | null {
  const result = document.querySelector<T>(selector);
  if (result) return result;

  const walk = (root: Document | ShadowRoot): T | null => {
    const els = root.querySelectorAll('*');
    for (const el of els) {
      if (el.shadowRoot) {
        const found = el.shadowRoot.querySelector<T>(selector);
        if (found) return found;
        const deep = walk(el.shadowRoot);
        if (deep) return deep;
      }
    }
    return null;
  };
  return walk(document);
}



// ── F1: Paste Tracking ────────────────────────────────────────────────────────

/**
 * Called on capture-phase 'paste' event.
 * Records the pasted text for the target element so that downstream detection
 * can tag matches with source='paste'.
 */
function onPaste(e: ClipboardEvent): void {
  if (!globalEnabled || !siteEnabled) return;

  const target = e.target as HTMLElement | null;
  if (!target || !isEditor(target) || isInsideShield(target)) return;

  const text = e.clipboardData?.getData('text/plain') ?? '';
  if (!text) return;

  // Record paste fragment
  if (!pasteFragments.has(target)) {
    pasteFragments.set(target, new Set());
  }
  pasteFragments.get(target)!.add(text.trim());

  // Detect PII in the pasted text right now for F3 and F4
  const pastedMatches = detect(text);
  for (const m of pastedMatches) {
    // F3: Track pasted PII values for response guard
    addPastedPIIValue(m.value);
  }



  // Tag matches with source='paste' when refresh() runs after this event
  // by scheduling a refresh — the pasteFragments WeakMap will be checked there
  setTimeout(refresh, 50);
}

/** Check whether a match's value was part of a paste into the given element. */
function isPastedMatch(el: HTMLElement, m: Match): boolean {
  const frags = pasteFragments.get(el);
  if (!frags || frags.size === 0) return false;
  for (const frag of frags) {
    if (frag.includes(m.value)) return true;
  }
  return false;
}

// ── Global Event Handlers ─────────────────────────────────────────────────────

/** Until when input events come from our own Restore, not the user typing.
 *  Arming auto-redact on them scrubbed the restored values straight back. */
let ownEditUntil = 0;

function onInput(): void {
  refresh();

  if (autoRedactEnabled && globalEnabled && siteEnabled && Date.now() > ownEditUntil) {
    autoRedactTimeoutId = setTimeout(() => {
      void doScrub();
    }, 1750); // 250ms debounce + 1750ms = 2000ms after last keystroke
  }
}

function isFocusInShield(): boolean {
  let el: Element | null = document.activeElement;
  while (el) {
    if (el.id === 'sether-shield-host') return true;
    if (el.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement;
    } else {
      break;
    }
  }
  return false;
}

function onFocusIn(): void {
  if (isFocusInShield()) return;
  refresh();
}

function isContextValid(): boolean {
  try {
    return !!(chrome.runtime && chrome.runtime.id);
  } catch {
    return false;
  }
}

/** Remove every listener, timer, observer and DOM node this content script owns.
 *  Safe to call when already torn down. */
function teardown(): void {
  try {
    activated = false;
    updateBadge(0); // the site left the allowlist: its count must not linger
    if (scanIntervalId) clearInterval(scanIntervalId);
    if (autoRedactTimeoutId) {
      clearTimeout(autoRedactTimeoutId);
      autoRedactTimeoutId = undefined;
    }
    if (onInputRaw) {
      document.removeEventListener('input', onInputRaw, true);
    } else if (onInputDebounced) {
      document.removeEventListener('input', onInputDebounced, true);
    }
    if (onFocusInDebounced) {
      document.removeEventListener('focusin', onFocusInDebounced, true);
    }
    if (onPasteHandler) {
      document.removeEventListener('paste', onPasteHandler, true);
    }
    document.removeEventListener('keydown', onKeydown, true);
    document.removeEventListener('click', onClickCapture, true);
    fileGate?.detach();
    fileGate = null;
    stopWatchingTries?.();
    stopWatchingTries = null;
    responseGuardObserver?.disconnect();
    responseGuardObserver = undefined;

    const host = document.getElementById('sether-shield-host');
    if (host) host.remove();
    document.getElementById('sether-shield-global-styles')?.remove();
  } catch {}
}

function refresh(): void {
  try {
    if (!isContextValid()) {
      teardown();
      return;
    }
    if (!activated || !shieldUI) return;
    releaseSentGrant();
    syncAliasMode(); // the grant belongs to one box: moving to another changes it
    if (!globalEnabled || !siteEnabled) {
      currentMatches = [];
      shieldUI.render(null, []);
      updateBadge(0);
      return;
    }
    const el = activeEditor();
    const text = el ? getText(el) : '';
    if (!text.trim()) {
      currentMatches = [];
      warnedFor = null; // sent or cleared: the next prompt gets its own heads-up
      shieldUI.render(el, []);
      updateBadge(0);
      return;
    }

    const rawMatches = freshMatches(text);

    // F1: Annotate each match with source='paste'/'typed'
    currentMatches = rawMatches.map((m) => ({
      ...m,
      source: el && isPastedMatch(el, m) ? 'paste' : 'typed',
    }));

    shieldUI.render(el, currentMatches);
    updateBadge(currentMatches.filter((m) => !dismissedKeys.has(matchKey(m))).length);
  } catch {
    /* never throw into the host page */
  }
}

// ── Pre-send heads-up ─────────────────────────────────────────────────────────
//
// Both listeners run in the capture phase on document, so they see Enter and
// the send click before the site's own handlers (which sit on the composer,
// the button, or React's root). The first send of a prompt that still has
// sensitive items is held once and the heads-up shown; sending again with the
// same items goes straight through. That is the whole contract: the same
// prompt is never held twice, so the worst case is one extra press.

/** The sensitive items the user was last warned about (null = none). */
let warnedFor: string | null = null;

/** Whether the last Enter press was held. Its auto-repeats, if the key stays
 *  down, are held with it; otherwise the site would send on the first repeat. */
let enterHeld = false;

/** Hold this send if `el` still has un-dismissed sensitive items the user has
 *  not been warned about yet. Returns whether it was held. */
function holdSend(el: HTMLElement, e: Event): boolean {
  const pending = freshMatches(getText(el)).filter((m) => !dismissedKeys.has(matchKey(m)));
  if (pending.length === 0) return false;
  const key = pending.map(matchKey).sort().join('\n');
  if (key === warnedFor) {
    // Going through. Once the site has sent and emptied the composer, re-arm
    // for the next prompt; the periodic refresh can miss the empty moment.
    // A newline in a plain textarea leaves text behind and stays un-armed.
    setTimeout(() => {
      if (!getText(el).trim()) warnedFor = null;
    }, 500);
    return false;
  }
  warnedFor = key;
  e.preventDefault();
  e.stopImmediatePropagation();
  // Reachable only while activated: both listeners are attached in activate().
  shieldUI?.toast(pending.length);
  return true;
}

function onKeydown(e: KeyboardEvent): void {
  if (!globalEnabled || !siteEnabled || e.key !== 'Enter') return;
  if (e.repeat) {
    if (enterHeld) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    return;
  }
  enterHeld = false;
  // Shift+Enter is a newline everywhere; Enter during IME composition picks a
  // candidate (CJK input), it does not send.
  if (e.shiftKey || e.altKey || e.isComposing || e.keyCode === 229) return;
  const el = e.composedPath()[0];
  if (!(el instanceof HTMLElement) || !isEditor(el) || isInsideShield(el)) return;
  try {
    enterHeld = holdSend(el, e);
  } catch {
    /* never block the site's send on our own error */
  }
  if (!enterHeld) setTimeout(releaseSentGrant, 600);
}

/** A send/submit button sitting with the composer. Labels are matched loosely
 *  (data-testid="send-button", aria-label="Send message", a submit button in
 *  the composer's form); the proximity check keeps a "Send feedback" button
 *  elsewhere on the page out of it. */
function isSendButton(btn: HTMLElement, el: HTMLElement): boolean {
  const near = (() => {
    let a: HTMLElement | null = el;
    for (let i = 0; i < 8 && a; i++, a = a.parentElement) if (a.contains(btn)) return true;
    return false;
  })();
  if (!near) return false;
  if (btn instanceof HTMLButtonElement && btn.type === 'submit' && btn.form?.contains(el)) return true;
  const label = ['data-testid', 'aria-label', 'id', 'class'].map((a) => btn.getAttribute(a) ?? '').join(' ');
  // "send-button", "Send message", "sendBtn", "composer-submit"; not "sender".
  return /\b[Ss](?:end|ubmit)(?![a-z])/.test(label);
}

function onClickCapture(e: MouseEvent): void {
  if (!globalEnabled || !siteEnabled || e.button !== 0) return;
  const target = e.composedPath()[0];
  if (!(target instanceof Element) || isInsideShield(target)) return;
  const btn = target.closest<HTMLElement>('button, [role="button"]');
  const el = lastEditor;
  if (!btn || !el?.isConnected || !isSendButton(btn, el)) return;
  let held = false;
  try {
    held = holdSend(el, e);
  } catch {
    /* never block the site's send on our own error */
  }
  if (!held) setTimeout(releaseSentGrant, 600);
}

function updateBadge(count: number): void {
  try {
    if (!isContextValid()) return;
    chrome.runtime?.sendMessage({ action: 'updateBadge', count });
  } catch { /* ignore — service worker may be asleep */ }
}

/** Scrub ALL non-dismissed PII from the active editor at once. Decoys
 *  without Pro take a free use first; with none left, the same items get
 *  labels and the countdown says when decoys are back. */
async function doScrub(): Promise<void> {
  if (autoRedactTimeoutId) {
    clearTimeout(autoRedactTimeoutId);
    autoRedactTimeoutId = undefined;
  }
  const el = activeEditor();
  if (!el) return;

  const pending = (text: string): Match[] => freshMatches(text).filter((m) => !dismissedKeys.has(matchKey(m)));
  const before = pending(getText(el));
  if (before.length === 0) return;
  // Planned only after the worker answers: a refused use changes every decoy.
  if (before.some(isDecoyReplacement)) await claimDecoy(el);

  const text = getText(el);
  const activeMatches = pending(text);
  if (activeMatches.length === 0) return;
  const planned = planReplacements(activeMatches, text);

  // Replace active matches from right to left to avoid index shifting
  const reversed = [...activeMatches].sort((a, b) => b.start - a.start);

  let successCount = 0;
  for (const m of reversed) {
    const replacement = planned.get(m) ?? replacementFor(m);
    if (replaceMatchInElement(el, m, replacement)) {
      recordReplacement(m.value, replacement, m.type, isDecoyReplacement(m));
      const source: 'paste' | 'typed' = isPastedMatch(el, m) ? 'paste' : 'typed';
      addRedactionRecord({
        pageUrl: location.origin,
        category: labelFor(m.type),
        redactedValue: replacement,
        timestamp: Date.now(),
        source,
      }).catch(() => {});
      successCount++;
    }
  }

  if (successCount > 0) {
    sweepRemaining(el);
    bumpStats(successCount).catch(() => {});
    setTimeout(refresh, 50);
  }
}

/**
 * Restore originals in the active editor: every decoy/mask this session put
 * into the text is swapped back to its real value. Pure text substitution via
 * the session vault — works no matter how the user edited around them.
 */
function doRestore(): void {
  const el = activeEditor();
  if (!el || replacementLog.size === 0) return;
  const text = getText(el);
  const restored = restoreText(text);
  if (restored !== text) {
    clearTimeout(autoRedactTimeoutId);
    autoRedactTimeoutId = undefined;
    ownEditUntil = Date.now() + 1000; // covers the 250 ms input debounce
    setText(el, restored);
    setTimeout(refresh, 50);
  }
}

/** Existing `[redacted-N]` placeholder for a value, else a fresh unique one. */
function redactPlaceholderFor(value: string): string {
  for (const [replacement, e] of replacementLog) {
    if (e.original === value && /^\[redacted-\d+\]$/.test(replacement)) return replacement;
  }
  return nextRedactPlaceholder();
}

/** Put a prompt from the composer into this page's chat box, after anything
 *  already there. The vault is re-read first so the decoys it carries count
 *  as applied replacements rather than fresh PII. */
async function insertFromComposer(text: string): Promise<InsertResponse> {
  if (!text.trim()) return { ok: false, reason: 'empty' };
  await hydrateVault();
  const el = activeEditor();
  if (!el) return { ok: false, reason: 'no-editor' };
  if (!setText(el, appendPrompt(getText(el), text))) return { ok: false, reason: 'no-editor' };
  el.focus();
  setTimeout(refresh, 50);
  return { ok: true };
}

// ── Context menu action (right-click → Sether Shield → redact/mask/decoy) ─────

/** The deepest active element, chased through open shadow roots. */
function deepActiveElement(): Element | null {
  let el: Element | null = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

/** Nearest editor element containing `node`, or null. */
function editorContaining(node: Node | null): HTMLElement | null {
  let el: Node | null = node;
  while (el) {
    if (el instanceof HTMLElement && isEditor(el) && !isInsideShield(el)) return el;
    el = el.parentNode instanceof Node ? el.parentNode : null;
  }
  return null;
}

/**
 * Replace the user's current selection (or, if focus was lost to the menu,
 * the first occurrence of `menuText` in the active editor) with a redaction,
 * mask, or decoy. Everything goes through the same vault as panel scrubs, so
 * right-click replacements restore exactly like any other.
 */
async function handleContextAction(asked: 'redact' | 'mask' | 'decoy', menuText: string): Promise<void> {
  let mode: 'redact' | 'mask' | 'decoy' | 'label' = asked;
  if (!activated || !siteEnabled) {
    showSiteOffNotice(menuText);
    return;
  }
  if (!globalEnabled) {
    shieldUI?.toastText(msg('pausedMessage'));
    return;
  }
  if (mode === 'decoy') {
    // No chat box, no use taken: the paths below say why. No decoy left: a
    // label goes in instead ("[Name 1]", as the card says), so the value
    // never stays in clear.
    const target = activeEditor();
    if (target && !(await claimDecoy(target))) mode = 'label';
  }

  const buildReplacement = (value: string): { replacement: string; type: string } => {
    const type = aliasTypeFor(value);
    if (mode === 'redact') return { replacement: redactPlaceholderFor(value), type };
    if (mode === 'label') {
      const box = activeEditor();
      const label = labelPlan([{ type, value, start: 0, end: value.length }], box ? getText(box) : '').get(value);
      return { replacement: label ?? redactPlaceholderFor(value), type };
    }
    if (mode === 'mask') {
      return { replacement: uniqueMask({ type, value, start: 0, end: value.length }, maskValue(value, type)), type };
    }
    return { replacement: aliasVault.aliasFor(type, value), type };
  };

  const finish = (el: HTMLElement, value: string, replacement: string, type: string): void => {
    recordReplacement(value, replacement, type, mode === 'decoy');
    sweepRemaining(el);
    addRedactionRecord({
      pageUrl: location.origin,
      category: mode === 'redact' ? 'redacted' : labelFor(type),
      redactedValue: replacement,
      timestamp: Date.now(),
      source: 'typed',
    }).catch(() => {});
    bumpStats(1).catch(() => {});
    shieldUI?.toastText(msg('selectionScrubbed', replacement));
    setTimeout(refresh, 50);
  };

  // Path 1: textarea/input with a live selection (survives the right-click).
  const ae = deepActiveElement();
  if ((ae instanceof HTMLTextAreaElement || ae instanceof HTMLInputElement) && !isInsideShield(ae)) {
    const start = ae.selectionStart ?? 0;
    const end = ae.selectionEnd ?? 0;
    if (end > start) {
      const value = ae.value.slice(start, end).trim();
      if (value) {
        const { replacement, type } = buildReplacement(value);
        // Splice exactly the trimmed span so edge whitespace survives.
        const innerStart = start + ae.value.slice(start, end).indexOf(value);
        setText(ae, ae.value.slice(0, innerStart) + replacement + ae.value.slice(innerStart + value.length));
        finish(ae, value, replacement, type);
        return;
      }
    }
  }

  // Path 2: contenteditable with a live selection.
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
    const range = sel.getRangeAt(0);
    const el = editorContaining(range.commonAncestorContainer);
    const raw = sel.toString();
    const value = raw.trim();
    if (el && value) {
      const { replacement, type } = buildReplacement(value);
      // insertText replaces the whole selection, so put back the edge
      // whitespace a word double-click selects (trailing space on Windows).
      const lead = raw.slice(0, raw.length - raw.trimStart().length);
      const trail = raw.slice(raw.trimEnd().length);
      el.focus();
      const ok = document.execCommand('insertText', false, lead + replacement + trail);
      if (!ok) {
        // execCommand refused (some editors) — positional fallback.
        const text = getText(el);
        const idx = text.indexOf(value);
        if (idx < 0 || !replaceMatchInElement(el, { type, value, start: idx, end: idx + value.length }, replacement)) {
          return;
        }
      }
      finish(el, value, replacement, type);
      return;
    }
  }

  // Path 3: focus was lost to the menu — fall back to Chrome's reported
  // selection text, located in the active editor.
  const fallbackValue = menuText.trim();
  const el = activeEditor();
  if (!el || !fallbackValue) {
    shieldUI?.toastText(msg('selectionNotEditable'));
    return;
  }
  const text = getText(el);
  const idx = text.indexOf(fallbackValue);
  if (idx < 0) {
    shieldUI?.toastText(msg('selectionNotEditable'));
    return;
  }
  const { replacement, type } = buildReplacement(fallbackValue);
  if (replaceMatchInElement(el, { type, value: fallbackValue, start: idx, end: idx + fallbackValue.length }, replacement)) {
    finish(el, fallbackValue, replacement, type);
  }
}

/** The note for a right-click action or the scan shortcut on a page Sether
 *  is not protecting. The one thing drawn off-allowlist, and only in answer
 *  to the user's own action: it reads nothing from the page. The button opens
 *  the Composer, which works on any page, with the selected text. */
function showSiteOffNotice(selection: string): void {
  const text = selection.trim();
  showPageNotice(msg('siteOffNotice'), msg(text ? 'composerOpenSelection' : 'composerOpen'), () => {
    try {
      chrome.runtime?.sendMessage({ action: 'openComposer', text });
    } catch { /* extension reloaded underneath the page */ }
  });
}

/** Place (or re-place) the countdown card so it does not sit on the open panel.
 *  Clears prior edges first: left/right or top/bottom can fight if the panel
 *  opens or the window is resized after the card first appeared. */
function placeWaitCard(pos: HTMLElement): void {
  pos.style.left = pos.style.right = pos.style.top = pos.style.bottom = '';
  Object.assign(pos.style, waitCardSpot());
}

/** A Pro feature's free use is spent: the countdown card, in the page's
 *  corner, until dismissed (or 20 s after the pointer last left it). */
function showWaitCard(feature: ProFeature): void {
  try {
    document.getElementById('sether-shield-notice')?.remove();
    const host = document.createElement('div');
    host.id = 'sether-shield-notice';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `${TRIES_CSS}
      .pos { position: fixed; z-index: 2147483647; width: min(340px, calc(100vw - 32px)); }`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const card = waitCard({
      feature,
      view: tries[feature],
      t: msg,
      lang: uiLanguage(),
      brand: true,
      onTrial: () => {
        openProPage('account');
        remove();
      },
      onDismiss: () => remove(),
    });
    const remove = (): void => {
      clearTimeout(timer);
      window.removeEventListener('resize', onMove);
      card.stop();
      host.remove();
    };
    const pos = document.createElement('div');
    pos.className = 'pos';
    placeWaitCard(pos);
    pos.append(card.el);
    // Stays while the pointer or keyboard focus is on it (a keyboard user
    // tabbing to the trial button must not lose the card mid-way).
    const hold = (): void => clearTimeout(timer);
    const release = (): void => {
      clearTimeout(timer);
      if (!pos.matches(':hover') && !pos.contains(root.activeElement)) timer = setTimeout(remove, 20_000);
    };
    const onMove = (): void => {
      if (pos.isConnected) placeWaitCard(pos);
    };
    pos.addEventListener('mouseenter', hold);
    pos.addEventListener('focusin', hold);
    pos.addEventListener('mouseleave', release);
    pos.addEventListener('focusout', () => setTimeout(release, 0));
    window.addEventListener('resize', onMove);
    timer = setTimeout(remove, 20_000);
    root.append(style, pos);
    (document.body ?? document.documentElement).append(host);
  } catch { /* a page that refuses foreign nodes: nothing to show */ }
}

/** Re-place a visible countdown card (panel opened/closed under it). */
function relocateWaitCard(): void {
  const pos = document.getElementById('sether-shield-notice')?.shadowRoot?.querySelector<HTMLElement>('.pos');
  if (pos) placeWaitCard(pos);
}

/** Where the countdown card goes: the page's bottom corner, unless the open
 *  panel is there; then beside it if there is room, else above it. */
function waitCardSpot(): Partial<CSSStyleDeclaration> {
  const corner = { right: '16px', bottom: '16px' };
  const r = shieldUI?.openPanelRect();
  if (!r) return corner;
  const width = Math.min(340, window.innerWidth - 32);
  const gap = 12;
  const bottom = `${Math.max(16, window.innerHeight - r.bottom)}px`;
  if (r.left - gap - 16 >= width) return { right: `${window.innerWidth - r.left + gap}px`, bottom };
  if (window.innerWidth - r.right - gap - 16 >= width) return { left: `${r.right + gap}px`, bottom };
  if (r.top - gap >= 300) return { right: '16px', bottom: `${window.innerHeight - r.top + gap}px` };
  return { right: '16px', top: '16px' };
}

/** A short note in the page's corner with one action and Dismiss. Gone after 10 s. */
function showPageNotice(text: string, actionLabel: string, onAction: () => void): void {
  try {
    document.getElementById('sether-shield-notice')?.remove();
    const host = document.createElement('div');
    host.id = 'sether-shield-notice';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      .n { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; max-width: 320px;
           display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border-radius: 12px;
           background: #111827; color: #f9fafb; font: 13px/1.45 system-ui, sans-serif;
           box-shadow: 0 10px 30px rgba(0,0,0,.25); }
      .row { display: flex; gap: 8px; justify-content: flex-end; }
      button { font: 600 12px system-ui, sans-serif; border-radius: 8px; padding: 6px 10px; cursor: pointer; }
      .open { background: #f97316; color: #fff; border: 0; }
      .close { background: transparent; color: #d1d5db; border: 1px solid #374151; }
    </style>
    <div class="n" role="status" dir="auto"><span class="t"></span>
      <div class="row"><button type="button" class="close"></button><button type="button" class="open"></button></div>
    </div>`;
    root.querySelector('.t')!.textContent = text;
    const open = root.querySelector<HTMLButtonElement>('.open')!;
    const close = root.querySelector<HTMLButtonElement>('.close')!;
    open.textContent = actionLabel;
    close.textContent = msg('dismiss');
    const remove = (): void => host.remove();
    open.addEventListener('click', () => {
      onAction();
      remove();
    });
    close.addEventListener('click', remove);
    setTimeout(remove, 10_000);
    (document.body ?? document.documentElement).append(host);
  } catch { /* a page that refuses foreign nodes: nothing to show */ }
}

/** How many logged replacements are currently present in the editor text. */
function restorableCount(el: HTMLElement | null): number {
  if (!el || replacementLog.size === 0) return 0;
  const text = getText(el);
  let n = 0;
  for (const replacement of replacementLog.keys()) {
    if (containsReplacement(text, replacement)) n++;
  }
  return n;
}

function matchesEqual(a: Match[], b: Match[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ma = a[i]!;
    const mb = b[i]!;
    if (
      ma.type !== mb.type ||
      ma.value !== mb.value ||
      ma.start !== mb.start ||
      ma.end !== mb.end
    ) {
      return false;
    }
  }
  return true;
}

// ── F3: AI Response Guard ─────────────────────────────────────────────────────

/**
 * Checks whether a detected PII value in an AI reply was "echoed" from
 * the user's pasted content this session.
 *
 * Definition: echoed = the value appears verbatim in pastedPIIValues.
 * This deliberately does NOT use fuzzy/similarity matching to avoid false
 * positives — only exact-string matches qualify as "echoed".
 */
function isEchoed(value: string): boolean {
  return pastedPIIValues.has(value);
}

/** A decoy from this session that the AI echoed back in its reply. */
interface DecoyEcho {
  /** The decoy string as it appears in the reply. */
  alias: string;
  /** The real value it stands in for. NEVER rendered in full in the UI. */
  original: string;
}

/** Which of this session's decoys appear in the given reply text.
 *  Whitespace-tolerant: the reply may render a decoy with line breaks or
 *  non-breaking spaces between its words. */
function decoyEchoesIn(text: string): DecoyEcho[] {
  const out: DecoyEcho[] = [];
  for (const [replacement, e] of replacementLog.entries()) {
    if (containsReplacement(text, replacement)) out.push({ alias: replacement, original: e.original });
  }
  return out;
}

/**
 * Swap decoys back to real values INSIDE a rendered AI reply, via DOM Ranges
 * (handles decoys split across text nodes / formatting). The element is marked
 * with data-sether-restored so the observer never re-flags the now-visible
 * originals as leaked PII. If the host SPA re-renders the message the decoys
 * simply come back — nothing breaks.
 */
function restoreInElement(el: HTMLElement): number {
  let restored = 0;
  for (const [replacement, original] of restorePairs()) {
    restored += replaceInElement(el, replacement, original);
  }
  if (restored > 0) el.setAttribute('data-sether-restored', '1');
  return restored;
}

/** Replace every occurrence of `from` in the rendered element with `to`, via
 *  DOM Ranges so a value split across text nodes or formatting still matches.
 *  Whitespace-tolerant like the text-level restore. Returns how many. */
function replaceInElement(el: HTMLElement, from: string, to: string): number {
  if (from.length === 0) return 0;
  let replaced = 0;
  // Search on from the end of the last insertion: `to` may contain `from`
  // (a watchlist term "Godfrey Lebo" replaced by "Godfrey"), and searching
  // from the start again repeated the restore until the guard tripped.
  let searchFrom = 0;
  // Re-walk after every edit: each Range edit reshapes the node map.
  let guard = 0;
  for (;;) {
    if (++guard > 200) break; // defensive bound, never loop a hostile DOM
    const { text, map } = getDOMTextAndMap(el);
    const re = flexPattern(from);
    if (!re) break;
    re.lastIndex = searchFrom;
    const m = re.exec(text);
    if (!m) break;
    const startPos = map[m.index];
    const endPos = map[m.index + m[0].length - 1];
    if (!startPos || !endPos || endPos.node.nodeType !== Node.TEXT_NODE) break;
    try {
      if (startPos.node === endPos.node) {
        // Inside one text node, edit that node. The chat app keeps writing to
        // the node it created; nodes inserted beside it were left behind and
        // garbled the reply on its next update.
        const value = startPos.node.nodeValue ?? '';
        startPos.node.nodeValue = value.slice(0, startPos.offset) + to + value.slice(endPos.offset + 1);
      } else {
        const range = document.createRange();
        range.setStart(startPos.node, startPos.offset);
        range.setEnd(endPos.node, endPos.offset + 1);
        range.deleteContents();
        range.insertNode(document.createTextNode(to));
      }
      replaced++;
      searchFrom = m.index + to.length;
    } catch {
      break;
    }
  }
  return replaced;
}

interface ReplyChoice {
  node: HTMLElement;
  number: number;
}

// The mark outlives the restore when the chat re-renders the reply's text
// (ChatGPT does on stream end, hover and edits): the replacements come back
// but the reply still looked restored, so it dropped off every list and could
// never be restored again. Replacements in the text mean it is not restored.
function isRestoredReply(node: HTMLElement): boolean {
  const marks = [
    node.closest<HTMLElement>('[data-sether-restored]'),
    ...node.querySelectorAll<HTMLElement>('[data-sether-restored]'),
  ].filter((el): el is HTMLElement => el !== null);
  if (!marks.length) return false;
  if (!decoyEchoesIn(blockText(node)).length) return true;
  for (const mark of marks) mark.removeAttribute('data-sether-restored');
  return false;
}

// Find replies in the currently rendered conversation when the panel opens.
// The automatic notification is once per finding. Manual access is repeatable.
function findRestorableReplies(): ReplyChoice[] {
  if (!replacementLog.size) return [];
  const choices: ReplyChoice[] = [];
  let number = 0;
  for (const node of document.querySelectorAll<HTMLElement>(REPLY_SELECTOR)) {
    if (node.closest(USER_TURN_SELECTOR) || node.parentElement?.closest(REPLY_SELECTOR)) continue;
    number++;
    if (!isRestoredReply(node) && decoyEchoesIn(blockText(node)).length) {
      choices.push({ node, number });
    }
  }
  return choices.reverse();
}

/** Show an in-panel response guard prompt when echoed PII or decoys are found. */
function showResponseGuardPrompt(
  matches: Match[],
  decoys: DecoyEcho[],
  responseEl: HTMLElement,
): void {
  const echoed = matches.filter(
    (m) => !responseGuardDismissed.has(matchKey(m)) && isEchoed(m.value)
  );
  const detected = matches.filter(
    (m) => !responseGuardDismissed.has(matchKey(m)) && !isEchoed(m.value)
  );

  if (echoed.length === 0 && detected.length === 0 && decoys.length === 0) return;

  // Reachable only while activated — the observer is attached in activate().
  shieldUI?.showResponseGuard(echoed, detected, decoys, responseEl);
}

/**
 * Start observing AI response nodes for new content.
 * Called once during boot — only attaches on supported AI chat UIs.
 */
function initResponseGuard(): void {
  if (responseGuardObserver) return;

  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  // Reply node → the findings last surfaced for it. The observer fires on
  // every mutation on the page (including the user typing the next prompt),
  // so without this a reply the user already reviewed and closed re-opened
  // the panel over and over and replaced the composer view.
  const shownFor = new WeakMap<HTMLElement, string>();

  responseGuardObserver = new MutationObserver(() => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!globalEnabled || !siteEnabled || (!pastedPIIValues.size && !replacementLog.size)) {
        shieldUI?.setReplyAvailable(false);
        return;
      }
      let canRestore = false;
      for (const sel of AI_RESPONSE_SELECTORS) {
        const nodes = document.querySelectorAll<HTMLElement>(sel);
        nodes.forEach((node) => {
          // A reply the user restored in place now legitimately shows the
          // originals — never re-flag it (that loop was a break-everything bug
          // waiting to happen: restore → detect originals → alert → repeat).
          // Selectors can match nested nodes of one reply (ChatGPT's assistant
          // div wraps .markdown.prose), so check both directions.
          if (isRestoredReply(node) || node.closest(USER_TURN_SELECTOR)) return;
          const text = blockText(node);
          if (!text.trim()) return;
          // Decoys the AI echoed back are EXPECTED — surface them via the
          // decoy section (with copy-restored), not as leaked PII.
          const matches = freshMatches(text);
          const decoys = decoyEchoesIn(text);
          if (decoys.length) canRestore = true;
          if (matches.length > 0 || decoys.length > 0) {
            const findings = [
              ...matches.filter((m) => !responseGuardDismissed.has(matchKey(m))).map(matchKey),
              ...decoys.map((d) => d.alias),
            ].join('\n');
            if (shownFor.get(node) === findings) return;
            shownFor.set(node, findings);
            showResponseGuardPrompt(matches, decoys, node);
          }
        });
      }
      shieldUI?.setReplyAvailable(canRestore);
    }, 800); // wait for streaming to settle
  });

  responseGuardObserver.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    // Claude marks a finished reply by flipping this attribute, which can be
    // the last change on the page.
    attributes: true,
    attributeFilter: ['data-is-streaming'],
  });
}

// ── Shield UI (global floating pill + panel) ──────────────────────────────────

class ShieldUI {
  #root: ShadowRoot;
  #pill: HTMLButtonElement;
  #count: HTMLSpanElement;
  #replyHint: HTMLSpanElement;
  #panel: HTMLDivElement;
  #toastEl: HTMLDivElement;
  #host: HTMLDivElement;
  #open = false;
  #enabled = true;
  #activeEl: HTMLElement | null = null;
  #lastRenderedMatches: Match[] = [];
  #replyChoices: ReplyChoice[] = [];
  #taughtRestoreLater = false;
  #lastRestorable = 0;
  /** A file held on its way into the chat; the panel shows it until settled. */
  #fileHold: Hold | null = null;
  #replyAvailable = false;

  constructor() {
    this.#host = document.createElement('div');
    this.#host.id = 'sether-shield-host';
    this.#host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; cursor: pointer;';
    
    // Load saved position
    try {
      chrome.storage?.local.get('shieldPosition', (r) => {
        const pos = r?.shieldPosition;
        if (pos && typeof pos.top === 'number') {
          const clampedTop = Math.max(8, Math.min(pos.top, window.innerHeight - 60));
          this.#host.style.top = `${clampedTop}px`;
          this.#host.style.bottom = 'auto';
          
          if (pos.side === 'left') {
            this.#host.style.right = 'auto';
            this.#host.style.left = '8px';
          } else if (pos.side === 'right') {
            this.#host.style.left = 'auto';
            this.#host.style.right = '8px';
          } else if (typeof pos.left === 'number') {
            const isLeft = pos.left < window.innerWidth / 2;
            if (isLeft) {
              this.#host.style.right = 'auto';
              this.#host.style.left = '8px';
            } else {
              this.#host.style.left = 'auto';
              this.#host.style.right = '8px';
            }
          }
        } else {
          this.#host.style.left = 'auto';
          this.#host.style.right = '8px';
          this.#host.style.bottom = '96px';
        }
      });
    } catch {
      this.#host.style.left = 'auto';
      this.#host.style.right = '8px';
      this.#host.style.bottom = '96px';
    }

    document.body.appendChild(this.#host);
    this.#root = this.#host.attachShadow({ mode: 'open' });
    this.#root.innerHTML = `
      <style>${SHIELD_CSS}</style>
      <div class="wrap">
        <div class="toast" part="toast"></div>
        <div class="panel" role="dialog" aria-label="Sether Shield"></div>
        <button class="pill" type="button" aria-label="Sether Shield">
          <span class="mark">${SHIELD_SVG}</span>
          <span class="count" hidden>0</span>
          <span class="reply-hint" hidden></span>
        </button>
      </div>`;
    this.#pill = this.#root.querySelector('.pill')!;
    this.#count = this.#root.querySelector('.count')!;
    this.#replyHint = this.#root.querySelector('.reply-hint')!;
    this.#replyHint.textContent = msg('composerReplyTitle');
    this.#panel = this.#root.querySelector('.panel')!;
    this.#toastEl = this.#root.querySelector('.toast')!;

    // Drag handlers
    let isDragging = false;
    let dragged = false;
    let startX = 0;
    let startY = 0;
    let initialLeft = 0;
    let initialTop = 0;

    this.#pill.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      isDragging = true;
      dragged = false;
      startX = e.clientX;
      startY = e.clientY;
      
      const rect = this.#host.getBoundingClientRect();
      initialLeft = rect.left;
      initialTop = rect.top;
      
      this.#host.style.cursor = 'grabbing';
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragged = true;
      
      let newLeft = initialLeft + dx;
      let newTop = initialTop + dy;
      
      const rect = this.#host.getBoundingClientRect();
      const maxLeft = window.innerWidth - rect.width - 8;
      const maxTop = window.innerHeight - rect.height - 8;
      
      newLeft = Math.max(8, Math.min(newLeft, maxLeft));
      newTop = Math.max(8, Math.min(newTop, maxTop));
      
      this.#host.style.right = 'auto';
      this.#host.style.bottom = 'auto';
      this.#host.style.left = `${newLeft}px`;
      this.#host.style.top = `${newTop}px`;
    });

    window.addEventListener('mouseup', () => {
      if (!isDragging) return;
      isDragging = false;
      this.#host.style.cursor = 'pointer';
      
      if (dragged) {
        const rect = this.#host.getBoundingClientRect();
        const isLeft = (rect.left + rect.width / 2 < window.innerWidth / 2);
        
        this.#host.style.bottom = 'auto';
        if (isLeft) {
          this.#host.style.right = 'auto';
          this.#host.style.left = '8px';
        } else {
          this.#host.style.left = 'auto';
          this.#host.style.right = '8px';
        }
        
        chrome.storage?.local.set({
          shieldPosition: { side: isLeft ? 'left' : 'right', top: rect.top }
        });
      } else {
        this.#toggle();
      }
    });

    // Native keyboard and assistive activation have no preceding mouse drag.
    this.#pill.addEventListener('click', (e) => {
      if (e.detail === 0) this.#toggle();
    });

    // Rows move the moment one acts (an accepted row goes, the next slides up),
    // so the second click of a double-click lands on a control the user never
    // aimed at: accepting or dismissing another finding, or undoing the scrub.
    // Only the first click of a double-click acts.
    this.#panel.addEventListener('click', (e) => {
      if (e.detail > 1 && (e.target as Element | null)?.closest?.('button')) e.stopPropagation();
    }, true);

    // The footer's composer button. Delegated because both the scrub panel and
    // the response guard re-render the footer with innerHTML.
    this.#panel.addEventListener('click', (e) => {
      if (!(e.target as Element | null)?.closest?.('.ft-composer')) return;
      e.stopPropagation();
      try {
        chrome.runtime?.sendMessage({ action: 'openComposer' });
      } catch { /* extension reloaded underneath the page */ }
      this.#close();
    });

    // Close panel when clicking outside the widget. The response guard notice
    // closes too, and its restore buttons go with it: the first time, say where
    // they went, or the user is left with a reply full of labels and no way back.
    document.addEventListener('click', (e) => {
      if (!this.#open) return;
      const path = e.composedPath();
      if (!path.includes(this.#host)) {
        const closingGuard = !!this.#panel.querySelector('.rg-hd');
        this.#close();
        if (closingGuard && !this.#taughtRestoreLater && findRestorableReplies().length) {
          this.#taughtRestoreLater = true;
          this.toastText(msg('replyRestoreLater'));
        }
      }
    }, true);
  }

  setEnabled(v: boolean): void {
    this.#enabled = v;
    this.#pill.classList.toggle('off', !v);
    if (!v) this.setReplyAvailable(false);
  }

  setReplyAvailable(available: boolean): void {
    this.#replyAvailable = available;
    // A held file outranks a reply: it is waiting on the user right now.
    const show = this.#enabled && (available || this.#fileHold !== null);
    // Text refreshed on every call: the language can change while the page is open.
    const title = msg(this.#fileHold ? 'fileCheckHeld' : 'composerReplyTitle');
    if (this.#replyHint.textContent !== title) this.#replyHint.textContent = title;
    this.#replyHint.hidden = !show;
    const label = show ? `Sether Shield · ${title}` : 'Sether Shield';
    if (this.#pill.getAttribute('aria-label') !== label) this.#pill.setAttribute('aria-label', label);
  }

  hide(): void { this.#host.style.display = 'none'; }
  show(): void { this.#host.style.display = ''; }

  openPanel(): void {
    if (!this.#open) this.#toggle();
  }

  render(el: HTMLElement | null, found: Match[]): void {
    this.#host.style.display = '';
    this.#activeEl = el;
    
    const activeMatches = found.filter((m) => !dismissedKeys.has(matchKey(m)));
    const n = activeMatches.length;
    
    this.#count.textContent = String(n);
    this.#count.hidden = n === 0;
    this.#pill.classList.toggle('alert', this.#enabled && n > 0);
    
    if (this.#open) {
      // The restore button's count changes without any new match (the prompt
      // was sent and the box emptied): it showed "(1)" and did nothing.
      const restoreCountChanged =
        !this.#panel.querySelector('.rg-hd') && restorableCount(el) !== this.#lastRestorable;
      if (!matchesEqual(this.#lastRenderedMatches, activeMatches) || restoreCountChanged) {
        this.#renderPanel(found);
        this.#lastRenderedMatches = activeMatches;
      }
    } else {
      this.#lastRenderedMatches = [];
    }
  }

  #toggle(): void {
    this.#open = !this.#open;
    this.#panel.classList.toggle('show', this.#open);
    
    if (this.#open) {
      this.#replyChoices = this.#enabled ? findRestorableReplies() : [];
      this.setReplyAvailable(this.#replyChoices.length > 0);
      const rect = this.#host.getBoundingClientRect();
      const isLeftHalf = rect.left < window.innerWidth / 2;
      const isTopHalf = rect.top < window.innerHeight / 2;
      
      this.#panel.classList.toggle('align-left', isLeftHalf);
      this.#panel.classList.toggle('align-right', !isLeftHalf);
      this.#panel.classList.toggle('align-bottom', isTopHalf);
      this.#panel.classList.toggle('align-top', !isTopHalf);
      
      const activeMatches = currentMatches.filter((m) => !dismissedKeys.has(matchKey(m)));
      this.#renderPanel(currentMatches);
      this.#lastRenderedMatches = activeMatches;
    } else {
      this.#replyChoices = [];
      this.#lastRenderedMatches = [];
    }
    // Panel moved under a spent-feature card: keep the card off it.
    relocateWaitCard();
  }

  #close(): void {
    if (this.#open) {
      this.#open = false;
      this.#panel.classList.remove('show');
      this.#replyChoices = [];
      this.#lastRenderedMatches = [];
      relocateWaitCard();
    }
  }

  #addReplyOptions(hasPromptFindings: boolean): void {
    if (!this.#replyChoices.length) return;
    const group = document.createElement('div');
    group.className = 'reply-options';
    for (const { node, number } of this.#replyChoices) {
      if (!node.isConnected || isRestoredReply(node)) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'review-reply';
      button.textContent = msg('replyRestoreOptions', String(number));
      button.addEventListener('click', () => {
        if (node.isConnected && !isRestoredReply(node) && !node.closest(USER_TURN_SELECTOR)) {
          const text = blockText(node);
          const replacements = decoyEchoesIn(text);
          if (replacements.length) {
            showResponseGuardPrompt(freshMatches(text), replacements, node);
            return;
          }
        }
        // The chat may have rerendered or navigated since the panel opened.
        this.#replyChoices = findRestorableReplies();
        this.setReplyAvailable(this.#replyChoices.length > 0);
        this.#renderPanel(currentMatches);
        this.toastText(msg('nothingToRestore'));
      });
      group.append(button);
    }
    const heading = this.#panel.querySelector('.hd');
    if (heading && group.childElementCount) {
      if (!hasPromptFindings) heading.textContent = msg('composerReplyTitle');
      heading.after(group);
    }
  }

  #renderPanel(found: Match[]): void {
    if (this.#fileHold) {
      this.#renderFileCard(this.#fileHold);
      return;
    }
    const activeMatches = found.filter((m) => !dismissedKeys.has(matchKey(m)));

    const listEl = this.#panel.querySelector('.list');
    const scrollTop = listEl ? listEl.scrollTop : 0;

    let rowsHtml = '';
    const editorText = this.#activeEl ? getText(this.#activeEl) : '';
    const planned = planReplacements(activeMatches, editorText);
    activeMatches.forEach((m, idx) => {
      const category = categoryText(m.type);
      const replacement = planned.get(m) ?? replacementFor(m);
      const key = matchKey(m);
      const sourceBadge = m.source === 'paste'
        ? `<span class="src-badge paste">📋 ${escapeHtml(msg('badgePasted'))}</span>`
        : '';
      const decoyBadge = aliasMode
        ? `<span class="src-badge decoy">🎭 ${escapeHtml(msg('badgeDecoy'))}</span>`
        : '';

      // Decoy suggestion chips — expanded for one row at a time.
      let chipsHtml = '';
      if (expandedSuggestKey === key) {
        const chips = suggestionsFor(m)
          .map(
            (s, ci) =>
              `<button class="chip" data-idx="${idx}" data-chip="${ci}" title="${escapeHtml(msg('useDecoy'))}">${escapeHtml(s)}</button>`,
          )
          .join('');
        chipsHtml = `
          <div class="chips">
            <span class="chips-label">${escapeHtml(msg('pickDecoy'))}</span>
            ${chips}
            <button class="chip chip-more" data-idx="${idx}" title="${escapeHtml(msg('moreDecoys'))}">🎲 ${escapeHtml(msg('moreDecoys'))}</button>
          </div>`;
      }

      rowsHtml += `
        <li class="match-row${expandedSuggestKey === key ? ' expanded' : ''}">
          <div class="match-info">
            <div class="match-meta">
              <span class="match-dot"></span>
              <span class="match-cat">${escapeHtml(category)}</span>
              ${sourceBadge}
              ${decoyBadge}
            </div>
            <div class="match-preview">
              <span class="match-orig">${escapeHtml(m.value)}</span>
              <span class="match-arrow">→</span>
              <span class="match-masked">${escapeHtml(replacement)}</span>
            </div>
            ${chipsHtml}
          </div>
          <div class="match-actions">
            <button class="match-accept" data-idx="${idx}" title="${escapeHtml(msg('accept'))}">✓</button>
            <button class="match-suggest" data-idx="${idx}" title="${escapeHtml(decoyTag() === null ? msg('pickDecoy') : `${msg('pickDecoy')} (${decoyTag()})`)}">🎭</button>
            <button class="match-dismiss" data-idx="${idx}" title="${escapeHtml(msg('dismiss'))}">×</button>
          </div>
        </li>
      `;
    });

    if (!this.#enabled) {
      this.#panel.innerHTML = `<div class="hd">Sether Shield</div><p class="muted">${escapeHtml(msg('pausedMessage'))}</p>${getFooter()}`;
      return;
    }

    // Mode toggle (mask ↔ decoy) + restore button are always available.
    const tag = decoyTag();
    const modeHtml = `
      <div class="mode" role="radiogroup" aria-label="Replacement mode">
        <button class="mode-btn${aliasMode ? '' : ' active'}" data-mode="mask">${escapeHtml(msg('maskMode'))}</button>
        <button class="mode-btn${aliasMode ? ' active' : ''}" data-mode="decoy">🎭 ${escapeHtml(msg('decoyMode'))}${tag === null ? '' : ` <span class="pro-tag${decoysAvailable() ? '' : ' wait'}">${escapeHtml(tag)}</span>`}</button>
      </div>`;

    const nRestorable = restorableCount(this.#activeEl);
    this.#lastRestorable = nRestorable;
    const restoreHtml =
      nRestorable > 0
        ? `<button class="restore" type="button">↩ ${escapeHtml(msg('restoreOriginals'))} (${nRestorable})</button>`
        : '';

    this.#panel.innerHTML = activeMatches.length
      ? `<div class="hd">${escapeHtml(activeMatches.length === 1 ? msg('itemsToScrubOne') : msg('itemsToScrub', String(activeMatches.length)))}</div>
         ${modeHtml}
         <ul class="list">${rowsHtml}</ul>
         <button class="scrub" type="button">${escapeHtml(aliasMode ? msg('decoyAll') : msg('scrubPrompt'))}</button>
         ${restoreHtml}${getFooter()}`
      : `<div class="hd">${escapeHtml(msg('nothingDetected'))}</div>
         ${modeHtml}
         <p class="muted">${escapeHtml(msg('keepTyping'))}</p>
         ${restoreHtml}${getFooter()}`;

    this.#addReplyOptions(activeMatches.length > 0);
    const newListEl = this.#panel.querySelector('.list');
    if (newListEl) newListEl.scrollTop = scrollTop;

    // Mode toggle listeners
    this.#panel.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const next = btn.getAttribute('data-mode') === 'decoy';
        if (next && !decoysAvailable()) {
          showWaitCard('decoy');
          return;
        }
        if (next === aliasMode && next === aliasModeSetting) return;
        setAliasMode(next);
        getSettings()
          .then((s) => setSettings({ ...s, aliasMode: next }))
          .catch(() => {});
        this.#renderPanel(currentMatches);
        this.#lastRenderedMatches = currentMatches.filter((m) => !dismissedKeys.has(matchKey(m)));
      });
    });

    // Restore listener
    this.#panel.querySelector<HTMLButtonElement>('.restore')?.addEventListener('click', (e) => {
      e.stopPropagation();
      doRestore();
    });

    // Action listeners
    if (activeMatches.length) {
      this.#panel.querySelectorAll<HTMLButtonElement>('.match-accept').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = parseInt(btn.getAttribute('data-idx') || '0', 10);
          const match = activeMatches[idx];
          if (match) void this.#accept(match, planned.get(match) ?? replacementFor(match), isDecoyReplacement(match));
        });
      });

      this.#panel.querySelectorAll<HTMLButtonElement>('.match-suggest').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = parseInt(btn.getAttribute('data-idx') || '0', 10);
          const match = activeMatches[idx];
          if (!match) return;
          if (!decoysAvailable()) {
            showWaitCard('decoy');
            return;
          }
          const key = matchKey(match);
          expandedSuggestKey = expandedSuggestKey === key ? null : key;
          this.#renderPanel(currentMatches);
        });
      });

      this.#panel.querySelectorAll<HTMLButtonElement>('.chip:not(.chip-more)').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = parseInt(btn.getAttribute('data-idx') || '0', 10);
          const ci = parseInt(btn.getAttribute('data-chip') || '0', 10);
          const match = activeMatches[idx];
          if (!match) return;
          const decoy = suggestionsFor(match)[ci];
          if (!decoy) return;
          // Chips opened with a decoy available can outlive it on an open page.
          if (!decoysAvailable()) {
            showWaitCard('decoy');
            return;
          }
          const key = matchKey(match);
          chosenDecoys.set(key, decoy);
          expandedSuggestKey = null;
          void this.#accept(match, decoy, true);
        });
      });

      this.#panel.querySelectorAll<HTMLButtonElement>('.chip-more').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = parseInt(btn.getAttribute('data-idx') || '0', 10);
          const match = activeMatches[idx];
          if (!match) return;
          suggestionCache.delete(matchKey(match)); // reshuffle
          this.#renderPanel(currentMatches);
        });
      });

      this.#panel.querySelectorAll<HTMLButtonElement>('.match-dismiss').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = parseInt(btn.getAttribute('data-idx') || '0', 10);
          const match = activeMatches[idx];
          if (match) this.#dismiss(match);
        });
      });
    }

    const scrubBtn = this.#panel.querySelector<HTMLButtonElement>('.scrub');
    scrubBtn?.addEventListener('click', () => void doScrub());
  }


  /** F3: Show an in-panel response guard prompt. */
  /** Show a held file (null: the hold is settled). Opens the panel. */
  showFileCheck(hold: Hold | null): void {
    const had = this.#fileHold !== null;
    this.#fileHold = hold;
    this.setReplyAvailable(this.#replyAvailable);
    if (!hold) {
      if (had && this.#open) this.#close();
      return;
    }
    if (!this.#open) this.#toggle();
    else this.#renderFileCard(hold);
  }

  #renderFileCard(hold: Hold): void {
    // Spent-card only when nothing was checked yet. A mid-drop that ran out of
    // free uses still keeps findings on files already paid for (mixed hold).
    const anyChecked = hold.files.some((h) => h.status === 'flagged' || h.status === 'clean' || h.status === 'unreadable');
    if (hold.files.some((h) => h.status === 'unchecked') && !anyChecked) {
      this.#renderUncheckedCard(hold);
      return;
    }
    const checking = hold.files.some((h) => h.status === 'checking');
    const flagged = hold.files.some((h) => h.status === 'flagged');
    const unchecked = hold.files.some((h) => h.status === 'unchecked');
    const title = checking ? 'fileCheckTitle' : flagged ? 'fileCheckFoundTitle' : unchecked ? 'tryFileHeldTitle' : 'fileCheckUnreadableTitle';
    const intro = checking ? 'fileCheckIntro' : flagged ? 'fileCheckFoundIntro' : unchecked ? 'tryFileHeldIntro' : 'fileCheckUnreadableIntro';
    const nextAt = tries.files.nextAt;
    const when = unchecked && nextAt !== null ? ` ${msg('tryNextCheck', readyWhen(nextAt, msg, uiLanguage()))}` : '';
    const rows = hold.files.map((h) => {
      const state =
        h.status === 'checking' ? msg('fileReading', h.file.name)
        : h.status === 'flagged' ? msg('fileCheckFileFound', String(h.findings.length))
        : h.status === 'clean' ? msg('fileCheckFileClean')
        : h.status === 'unreadable' ? msg('fileCheckFileUnreadable')
        : h.status === 'unchecked' ? msg('tryFileUnchecked')
        : msg('fileCheckFileSkipped');
      const finds = h.findings.slice(0, 6).map((f) => {
        const value = f.value.length > 40 ? `${f.value.slice(0, 39)}…` : f.value;
        return `<span class="fc-find">${escapeHtml(categoryText(f.type))}: ${escapeHtml(value)}</span>`;
      }).join('');
      return `
        <li class="match-row">
          <div class="match-info">
            <div class="match-meta"><span class="match-dot${h.status === 'flagged' ? '' : ' decoy-dot'}"></span><span class="match-cat fc-name">${escapeHtml(h.file.name)}</span></div>
            <div class="fc-state${checking && h.status === 'checking' ? ' busy' : ''}">${escapeHtml(state)}</div>
            ${finds ? `<div class="fc-finds">${finds}</div>` : ''}
          </div>
        </li>`;
    }).join('');
    const buttons = checking
      ? `<button class="fc-send restore" type="button">${escapeHtml(msg('fileCheckSendNow'))}</button>
         <button class="fc-remove restore" type="button">${escapeHtml(msg('fileCheckRemove'))}</button>`
      : `${flagged ? `<button class="fc-composer scrub" type="button">${escapeHtml(msg('fileCheckOpenComposer'))}</button>` : ''}
         <button class="fc-send restore" type="button">${escapeHtml(msg(unchecked && !flagged ? 'fileCheckSendNow' : 'fileCheckSendAnyway'))}</button>
         <button class="fc-remove restore" type="button">${escapeHtml(msg('fileCheckRemove'))}</button>
         ${unchecked ? `<button class="fc-trial restore" type="button">${escapeHtml(`${msg('tryFileTrial')} ↗`)}</button>` : ''}`;
    this.#panel.innerHTML = `
      <div class="hd fc-hd">🛡 ${escapeHtml(msg(title))}</div>
      <p class="muted">${escapeHtml(msg(intro) + when)}</p>
      <ul class="list">${rows}</ul>
      ${buttons}
      ${getFooter()}`;
    this.#panel.querySelector('.fc-send')?.addEventListener('click', (e) => {
      e.stopPropagation();
      fileGate?.sendAnyway();
    });
    this.#panel.querySelector('.fc-remove')?.addEventListener('click', (e) => {
      e.stopPropagation();
      fileGate?.remove();
    });
    this.#panel.querySelector('.fc-composer')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!fileGate?.cleanInComposer()) return;
      try {
        chrome.runtime?.sendMessage({ action: 'cleanInComposer' });
      } catch { /* extension reloaded underneath the page */ }
    });
    this.#panel.querySelector('.fc-trial')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openProPage('account');
    });
  }

  /** Free file checks spent before any file was read: nothing was checked, so
   *  the user decides. Removing is first; sending means sending unseen. */
  #renderUncheckedCard(hold: Hold): void {
    const nextAt = tries.files.nextAt;
    const when = nextAt === null ? '' : ` ${msg('tryNextCheck', readyWhen(nextAt, msg, uiLanguage()))}`;
    const rows = hold.files.map((h) => `
        <li class="match-row">
          <div class="match-info">
            <div class="match-meta"><span class="match-dot"></span><span class="match-cat fc-name">${escapeHtml(h.file.name)}</span></div>
            <div class="fc-state">${escapeHtml(msg(h.status === 'unchecked' ? 'tryFileUnchecked' : 'fileCheckFileSkipped'))}</div>
          </div>
        </li>`).join('');
    this.#panel.innerHTML = `
      <div class="hd fc-hd">🛡 ${escapeHtml(msg('tryFileHeldTitle'))}</div>
      <p class="muted">${escapeHtml(msg('tryFileHeldIntro') + when)}</p>
      <ul class="list">${rows}</ul>
      <button class="fc-remove scrub" type="button">${escapeHtml(msg('fileCheckRemove'))}</button>
      <button class="fc-send restore" type="button">${escapeHtml(msg('fileCheckSendNow'))}</button>
      <button class="fc-trial restore" type="button">${escapeHtml(`${msg('tryFileTrial')} ↗`)}</button>
      ${getFooter()}`;
    this.#panel.querySelector('.fc-remove')?.addEventListener('click', (e) => {
      e.stopPropagation();
      fileGate?.remove();
    });
    this.#panel.querySelector('.fc-send')?.addEventListener('click', (e) => {
      e.stopPropagation();
      fileGate?.sendAnyway();
    });
    this.#panel.querySelector('.fc-trial')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openProPage('account');
    });
  }

  showResponseGuard(
    echoed: Match[],
    detected: Match[],
    decoys: DecoyEcho[],
    responseEl: HTMLElement,
  ): void {
    if (!this.#open) this.#toggle();

    let rowsHtml = '';

    if (decoys.length > 0) {
      // Numbered labels are the default replacement: call them labels, not decoys.
      const labelCount = decoys.filter((d) => isNumberedLabel(d.alias)).length;
      const allLabels = labelCount === decoys.length;
      const heading = allLabels ? 'labelsInReply' : labelCount > 0 ? 'replacementsInReply' : 'decoysInReply';
      rowsHtml += `<p class="rg-label rg-decoy">${allLabels ? '🏷' : '🎭'} ${escapeHtml(msg(heading))} (${decoys.length}):</p>`;
      decoys.forEach((d, idx) => {
        const maskedOriginal = maskValue(d.original, 'DEFAULT');
        const isLabel = isNumberedLabel(d.alias);
        rowsHtml += `
          <li class="match-row">
            <div class="match-info">
              <div class="match-meta">
                <span class="match-dot${isLabel ? '' : ' decoy-dot'}"></span>
                <span class="match-cat">${escapeHtml(msg(isLabel ? 'fileActionLabel' : 'decoyMode'))}</span>
              </div>
              <div class="match-preview">
                <span class="match-masked">${escapeHtml(d.alias)}</span>
                <span class="match-arrow">←</span>
                <span class="match-orig">${escapeHtml(maskedOriginal)}</span>
              </div>
            </div>
            <div class="match-actions">
              <button class="rg-skip" data-idx="${idx}" data-kind="decoy" title="${escapeHtml(msg('dismiss'))}">×</button>
            </div>
          </li>`;
      });
    }

    if (echoed.length > 0) {
      rowsHtml += `<p class="rg-label rg-echo">⚠️ ${escapeHtml(msg('echoedFromInput', String(echoed.length)))}</p>`;
      echoed.forEach((m, idx) => {
        const masked = maskValue(m.value, m.type);
        rowsHtml += `
          <li class="match-row">
            <div class="match-info">
              <div class="match-meta">
                <span class="match-dot rg-dot"></span>
                <span class="match-cat">${escapeHtml(categoryText(m.type))}</span>
              </div>
              <div class="match-preview">
                <span class="match-orig">${escapeHtml(m.value)}</span>
                <span class="match-arrow">→</span>
                <span class="match-masked">${escapeHtml(masked)}</span>
              </div>
            </div>
            <div class="match-actions">
              <button class="rg-mask" data-idx="${idx}" data-kind="echo" title="${escapeHtml(msg('maskInReply'))}">🛡</button>
              <button class="rg-skip" data-idx="${idx}" data-kind="echo" title="${escapeHtml(msg('dismiss'))}">×</button>
            </div>
          </li>`;
      });
    }

    if (detected.length > 0) {
      rowsHtml += `<p class="rg-label">${escapeHtml(msg('detectedInReply', String(detected.length)))}</p>`;
      detected.forEach((m, idx) => {
        const masked = maskValue(m.value, m.type);
        rowsHtml += `
          <li class="match-row">
            <div class="match-info">
              <div class="match-meta">
                <span class="match-dot"></span>
                <span class="match-cat">${escapeHtml(categoryText(m.type))}</span>
              </div>
              <div class="match-preview">
                <span class="match-orig">${escapeHtml(m.value)}</span>
                <span class="match-arrow">→</span>
                <span class="match-masked">${escapeHtml(masked)}</span>
              </div>
            </div>
            <div class="match-actions">
              <button class="rg-skip" data-idx="${idx}" data-kind="detected" title="${escapeHtml(msg('dismiss'))}">×</button>
            </div>
          </li>`;
      });
    }

    const copyRestoredHtml =
      decoys.length > 0
        ? `<button class="rg-restore-inplace" type="button">👁 ${escapeHtml(msg('showRealValues'))}</button>
           <button class="rg-copy-restored" type="button">↩ ${escapeHtml(msg('copyRealValues'))}</button>`
        : '';

    this.#panel.innerHTML = `
      <div class="hd rg-hd">🛡 ${escapeHtml(msg('responseGuardTitle'))}</div>
      <p class="muted">${escapeHtml(msg('responseGuardIntro'))}</p>
      <ul class="list">${rowsHtml}</ul>
      ${copyRestoredHtml}
      ${getFooter()}`;

    // Restore-in-place: swap decoys back to the real values inside the reply
    // itself. Display-only DOM edit; if the site re-renders, decoys return.
    this.#panel
      .querySelector<HTMLButtonElement>('.rg-restore-inplace')
      ?.addEventListener('click', (e) => {
        e.stopPropagation();
        const btn = e.currentTarget as HTMLButtonElement;
        const n = restoreInElement(responseEl);
        btn.textContent = n > 0 ? `✓ ${msg('restoredInReply', String(n))}` : msg('nothingToRestore');
        btn.disabled = true;
      });

    // Copy-with-real-values: clipboard gets the reply with every decoy swapped
    // back to its original. The restored text NEVER touches the page DOM.
    this.#panel
      .querySelector<HTMLButtonElement>('.rg-copy-restored')
      ?.addEventListener('click', (e) => {
        e.stopPropagation();
        const btn = e.currentTarget as HTMLButtonElement;
        const replyText = blockText(responseEl, true).trim();
        const restored = restoreText(replyText);
        navigator.clipboard
          .writeText(restored)
          .then(() => {
            btn.textContent = `✓ ${msg('copiedRealValues')}`;
            setTimeout(() => {
              btn.textContent = `↩ ${msg('copyRealValues')}`;
            }, 2000);
          })
          .catch(() => {
            btn.textContent = msg('copyFailed');
          });
      });

    // Mask-in-reply: swap the echoed value for its mask inside the rendered
    // reply. Display-only, like "Show real values": the site's copy is
    // untouched and a re-render brings the value back.
    this.#panel.querySelectorAll<HTMLButtonElement>('.rg-mask').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-idx') || '0', 10);
        const m = echoed[idx];
        if (!m) return;
        if (replaceInElement(responseEl, m.value, maskValue(m.value, m.type)) === 0) {
          this.toastText(msg('nothingToMask'));
          return;
        }
        addResponseGuardDismissed(matchKey(m));
        this.toastText(msg('maskedInReply'));
        const rest = echoed.filter((_, i) => i !== idx);
        if (rest.length + detected.length + decoys.length === 0) this.#close();
        else this.showResponseGuard(rest, detected, decoys, responseEl);
      });
    });

    // Dismiss: drop the row from this notice, closing it when nothing is left.
    // A decoy row is only hidden here: dismissing it session-wide also hid the
    // reply from "Restore a reply", leaving no way back to the real values.
    // Detected values stay dismissed so they are not flagged again.
    this.#panel.querySelectorAll<HTMLButtonElement>('.rg-skip').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-idx') || '0', 10);
        const kind = btn.getAttribute('data-kind');
        const without = <T,>(list: T[], k: string): T[] => (kind === k ? list.filter((_, i) => i !== idx) : list);
        if (kind !== 'decoy') {
          const m = kind === 'echo' ? echoed[idx] : detected[idx];
          if (!m) return;
          addResponseGuardDismissed(matchKey(m));
        }
        const rest = { echoed: without(echoed, 'echo'), detected: without(detected, 'detected'), decoys: without(decoys, 'decoy') };
        if (rest.echoed.length + rest.detected.length + rest.decoys.length === 0) this.#close();
        else this.showResponseGuard(rest.echoed, rest.detected, rest.decoys, responseEl);
      });
    });
  }

  /** Swap one match. A decoy without Pro takes the prompt's free use first;
   *  refused, nothing changes and the row shows its label instead. */
  async #accept(m: Match, replacement: string, decoy: boolean): Promise<void> {
    const el = this.#activeEl;
    if (!el) return;
    if (decoy && !(await claimDecoy(el))) {
      // No decoy left: the label the row now shows goes in, never nothing.
      replacement = planReplacements([m], getText(el)).get(m) ?? replacementFor(m);
      decoy = isDecoyReplacement(m);
    }

    if (replaceMatchInElement(el, m, replacement)) {
      recordReplacement(m.value, replacement, m.type, decoy);
      sweepRemaining(el);
      addRedactionRecord({
        pageUrl: location.origin,
        category: labelFor(m.type),
        redactedValue: replacement,
        timestamp: Date.now(),
        source: m.source,
      }).catch(() => {});
      bumpStats(1).catch(() => {});
      refresh();
    }
  }

  #dismiss(m: Match): void {
    addDismissedKey(matchKey(m));
    refresh();
  }

  /** Where the open panel is on screen, or null when it is closed. */
  openPanelRect(): DOMRect | null {
    return this.#open ? this.#panel.getBoundingClientRect() : null;
  }

  /** Draw the open panel again after what a replacement would be changed
   *  (Pro, a free use, the mode). Leaves a reply check or file hold alone. */
  redraw(): void {
    if (!this.#open || this.#fileHold || this.#panel.querySelector('.rg-hd')) return;
    this.#renderPanel(currentMatches);
    this.#lastRenderedMatches = currentMatches.filter((m) => !dismissedKeys.has(matchKey(m)));
  }

  /** Show an arbitrary short text toast (context-menu feedback etc.). */
  toastText(s: string): void {
    // Long notes stay up long enough to read.
    this.#showToast(s, Math.max(2600, s.length * 55));
  }

  toast(n: number): void {
    this.#showToast(msg('headsUp', String(n)), 3200);
  }

  /** Show a note beside the pill, on the side with room: above it and
   *  right-aligned by default, below it when the pill sits in the top half
   *  (above it the send-hold warning was off-screen), left-aligned when the
   *  pill is on the left. */
  #showToast(text: string, ms: number): void {
    const el = this.#toastEl as HTMLDivElement & { timeoutId?: ReturnType<typeof setTimeout>; displayTimeoutId?: ReturnType<typeof setTimeout> };
    clearTimeout(el.timeoutId);
    clearTimeout(el.displayTimeoutId);
    const rect = this.#host.getBoundingClientRect();
    el.classList.toggle('align-left', rect.left < window.innerWidth / 2);
    el.classList.toggle('below', rect.top < window.innerHeight / 2);
    el.textContent = text;
    el.style.display = 'block';
    el.timeoutId = setTimeout(() => el.classList.add('show'), 10);
    el.timeoutId = setTimeout(() => {
      el.classList.remove('show');
      el.displayTimeoutId = setTimeout(() => {
        if (!el.classList.contains('show')) el.style.display = 'none';
      }, 200);
    }, ms);
  }
}

function injectGlobalStyles(): void {
  try {
    const id = 'sether-shield-global-styles';
    if (document.getElementById(id)) return;
    const style = document.createElement('style');
    style.id = id;
    style.textContent = `
      #prompt-textarea u,
      #prompt-textarea span[style*="underline"],
      #prompt-textarea .underline,
      div[contenteditable="true"] u,
      div[contenteditable="true"] span[style*="underline"],
      div[contenteditable="true"] .underline,
      .ql-editor u,
      .ql-editor span[style*="underline"] {
        text-decoration: underline !important;
        text-decoration-style: dashed !important;
        text-decoration-color: #ea580c !important;
        text-decoration-thickness: 1.5px !important;
        text-underline-offset: 3px !important;
      }
    `;
    document.head.appendChild(style);
  } catch {}
}

// ── Boot ──────────────────────────────────────────────────────────────────────

/** Bring the shield live on this origin. Idempotent.
 *
 *  Everything that touches the host page lives here, never in boot(), so that a
 *  non-allowlisted origin gets zero listeners, zero timers, and zero injected
 *  DOM. That keeps #sether-shield-host off pages the user never opted into, so
 *  a page cannot fingerprint the extension by looking for it. */
/** Stops watching the free tries. Watched only while the page is protected:
 *  off-allowlist pages get no timers (see activate and teardown). */
let stopWatchingTries: (() => void) | null = null;

function activate(): void {
  if (activated) return;
  activated = true;

  injectGlobalStyles();
  stopWatchingTries ??= watchTries((views) => {
    tries = views;
    syncAliasMode();
    shieldUI?.redraw();
  });

  shieldUI = new ShieldUI();
  shieldUI.setEnabled(globalEnabled);

  // Images and documents on their way into the chat (beta, see file-gate.ts).
  fileGate = new FileGate({
    enabled: () => activated && globalEnabled && siteEnabled && checkFilesEnabled,
    // One free check per successfully read file. None left: later files in
    // the same drop wait unchecked, and the panel asks (see #renderFileCard).
    claim: () => (proActive ? Promise.resolve(true) : claimFeature('files', undefined, false)),
    detect: (text) => freshMatches(text).filter((m) => !dismissedKeys.has(matchKey(m))),
    render: (hold) => shieldUI?.showFileCheck(hold),
    toast: (text) => shieldUI?.toastText(text),
    t: msg,
    editor: () => activeEditor(),
  });
  fileGate.attach();

  // F1: Paste tracking (capture-phase, fires before input event)
  onPasteHandler = (e: ClipboardEvent) => onPaste(e);
  document.addEventListener('paste', onPasteHandler, true);

  // Auto-detect typed content
  onInputDebounced = debounce(onInput, 250);
  onInputRaw = () => {
    if (autoRedactTimeoutId) {
      clearTimeout(autoRedactTimeoutId);
      autoRedactTimeoutId = undefined;
    }
    onInputDebounced?.();
  };
  onFocusInDebounced = debounce(onFocusIn, 100);

  document.addEventListener('input', onInputRaw, true);
  document.addEventListener('focusin', onFocusInDebounced, true);
  document.addEventListener('keydown', onKeydown, true);
  document.addEventListener('click', onClickCapture, true);

  // Periodic scanner + DOM watchdog.
  // ChatGPT and other SPAs can replace document.body during navigation,
  // which detaches the shield host element. Re-mount ShieldUI if that happens.
  scanIntervalId = setInterval(() => {
    if (!document.getElementById('sether-shield-host')) {
      // Host was removed — re-create the UI
      try {
        shieldUI = new ShieldUI();
        shieldUI.setEnabled(globalEnabled);
      } catch { /* ignore */ }
    }
    refresh();
  }, 2000);

  // F3: AI Response Guard — only relevant on AI chat UIs
  initResponseGuard();

  refresh();
}

/** Stand the shield down on this origin. Idempotent. */
function deactivate(): void {
  if (!activated) return;
  teardown();
}

/** Re-read the allowlist and activate/deactivate to match. Called whenever the
 *  user edits their sites from the popup, so the change lands on the open tab
 *  without forcing a reload (which would destroy an in-progress prompt). */
async function syncSiteState(): Promise<void> {
  try {
    siteEnabled = await isSiteEnabled(location.origin);
    if (siteEnabled) activate();
    else deactivate();
  } catch { /* ignore */ }
}

/** Listeners registered on every origin, allowlisted or not.
 *
 *  These are the one exception to "nothing runs off-allowlist": they attach to
 *  chrome.* (not to the page) and read nothing from it. They exist so that
 *  "Add current site" in the popup can activate this tab in place. */
function registerRuntimeListeners(): void {
  try {
    chrome.storage?.onChanged.addListener((changes) => {
      if (changes.settings) {
        globalEnabled = changes.settings.newValue?.enabled ?? true;
        autoRedactEnabled = changes.settings.newValue?.autoRedact ?? false;
        checkFilesEnabled = changes.settings.newValue?.checkFiles ?? false;
        setAliasMode(changes.settings.newValue?.aliasMode ?? false);
        if (!autoRedactEnabled && autoRedactTimeoutId) {
          clearTimeout(autoRedactTimeoutId);
          autoRedactTimeoutId = undefined;
        }
        shieldUI?.setEnabled(globalEnabled);
        loadTranslations().then(() => refresh());
      }
      if (changes.siteSettings) void syncSiteState();
      // The composer (or another tab) swapped values in. Pick them up so a
      // decoy pasted or inserted here is not re-flagged, and restores in replies.
      if (changes[VAULT_KEY]) void hydrateVault().then(() => { if (activated) refresh(); });
      if (changes.customRules) {
        // Reload custom rules into detector when changed from popup
        getCustomRules().then((rules) => applyCustomRules(rules));
      }
      if (changes.customTerms) {
        // Watchlist file imported/cleared from popup — live-reload detectors
        getCustomTerms()
          .then((terms) => {
            applyCustomTerms(terms);
            refresh();
          })
          .catch(() => {});
      }
    });
  } catch { /* ignore */ }

  try {
    chrome.runtime?.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.action === 'triggerScan') {
        // Off-allowlist there is nothing to scan; say so rather than lie.
        if (!activated) {
          showSiteOffNotice('');
          sendResponse({ ok: false, reason: 'site-not-enabled' });
          return true;
        }
        refresh();
        shieldUI?.openPanel();
        sendResponse({ ok: true });
      } else if (message.action === 'getStatus') {
        sendResponse({
          matchCount: currentMatches.filter((m) => !dismissedKeys.has(matchKey(m))).length,
          enabled: globalEnabled,
          siteEnabled,
        });
      } else if (message.action === 'reloadRules') {
        // Rules changed from popup — reload into detector
        getCustomRules().then((rules) => applyCustomRules(rules));
        sendResponse({ ok: true });
      } else if (message.action === 'reloadSites') {
        void syncSiteState().then(() => sendResponse({ ok: true }));
      } else if (message.action === 'contextAction') {
        const mode = message.mode as 'redact' | 'mask' | 'decoy';
        const acted = activated && siteEnabled && globalEnabled;
        void handleContextAction(mode, String(message.selectionText ?? ''));
        sendResponse(acted ? { ok: true } : { ok: false, reason: activated ? 'paused' : 'site-not-enabled' });
      } else if (message.action === 'takeHeldFile') {
        // The Composer asks for the file the user chose to clean there.
        void (fileGate?.takeForComposer() ?? Promise.resolve(null)).then((file) => sendResponse(file ?? { ok: false }));
      } else if (message.action === 'composerInsertFile') {
        // Off-allowlist the shield never touches the page, composer included.
        if (!activated || !fileGate) {
          sendResponse({ ok: false, reason: 'site-not-enabled' });
          return true;
        }
        try {
          const bytes = Uint8Array.from(atob(String(message.data ?? '')), (c) => c.charCodeAt(0));
          const file = new File([bytes], String(message.name ?? 'file'), { type: String(message.type ?? '') });
          sendResponse(fileGate.insert(file) ? { ok: true } : { ok: false, reason: 'no-editor' });
        } catch {
          sendResponse({ ok: false, reason: 'no-editor' });
        }
      } else if (message.action === 'composerInsert') {
        // Off-allowlist the shield never touches the page, composer included.
        if (!activated) {
          sendResponse({ ok: false, reason: 'site-not-enabled' });
          return true;
        }
        void insertFromComposer(String(message.text ?? '')).then(sendResponse);
      }
      return true;
    });
  } catch { /* ignore */ }
}

async function boot(): Promise<void> {
  try {
    await loadTranslations();
    siteEnabled = await isSiteEnabled(location.origin);

    // Load custom rules and apply to detector
    try {
      const rules = await getCustomRules();
      applyCustomRules(rules);
    } catch { /* ignore */ }

    // Load watchlist terms (imported file) and apply to detector
    try {
      const terms = await getCustomTerms();
      applyCustomTerms(terms);
    } catch { /* ignore */ }

    // Rehydrate the restore vault from the session mirror (memory-only,
    // survives reloads) so replies to prompts scrubbed before a refresh
    // can still be restored.
    await hydrateVault();
    proActive = (await getProView()).active;
    tries = await getTries();

    try {
      const v = await new Promise<Record<string, unknown>>((resolve) => {
        chrome.storage?.local.get('settings', (r) => resolve(r ?? {}));
      });
      globalEnabled =
        (v?.settings as { enabled?: boolean } | undefined)?.enabled ?? true;
      autoRedactEnabled =
        (v?.settings as { autoRedact?: boolean } | undefined)?.autoRedact ?? false;
      setAliasMode((v?.settings as { aliasMode?: boolean } | undefined)?.aliasMode ?? false);
      checkFilesEnabled =
        (v?.settings as { checkFiles?: boolean } | undefined)?.checkFiles ?? false;
    } catch {
      /* storage unavailable — run with defaults */
    }

    // Register before the allowlist gate, so an off-allowlist tab can still be
    // switched on from the popup without a reload.
    registerRuntimeListeners();

    // Pro can start, renew or end while the page is open.
    watchPro((view) => {
      if (view.active === proActive) return;
      proActive = view.active;
      syncAliasMode();
      if (activated) {
        refresh();
        shieldUI?.redraw();
      }
    });

    if (siteEnabled) activate();
  } catch {
    /* never throw into the host page */
  }
}

// ── SVG Icons ─────────────────────────────────────────────────────────────────

const SHIELD_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';

function getFooter(): string {
  return `<div class="ft"><span class="lock">●</span> ${escapeHtml(msg('localPrivacy'))} <a href="https://sether.ai" target="_blank" rel="noopener">sether</a>
    <button class="ft-composer" type="button">✎ ${escapeHtml(msg('composerOpen'))}</button></div>`;
}

// ── CSS ───────────────────────────────────────────────────────────────────────

const SHIELD_CSS = `
  :host, * { box-sizing: border-box; }
  .wrap { position: relative; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
  .pill { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 12px; border: none; border-radius: 999px; background: linear-gradient(135deg, #f97316 0%, #ea580c 100%); color: #fff; cursor: pointer; box-shadow: 0 6px 20px -6px rgba(249,115,22,.5); transition: transform .15s; }
  .reply-hint { font: 600 12px/1 system-ui, sans-serif; white-space: nowrap; }
  .pill:active { cursor: grabbing; }
  .pill:hover { transform: translateY(-1px); }
  .pill:focus-visible { outline: 2px solid #f97316; outline-offset: 2px; }
  .pill.alert { background: linear-gradient(135deg, #ef4444 0%, #f97316 100%); box-shadow: 0 6px 20px -6px rgba(239,68,68,.7); animation: pulse 2s ease-in-out infinite; }
  .pill.off { background: #71717a; box-shadow: none; opacity: .8; }
  .mark { display: inline-flex; pointer-events: none; }
  .count { font: 600 12px/1 ui-monospace, monospace; background: rgba(255,255,255,.25); padding: 2.5px 6.5px; border-radius: 999px; pointer-events: none; }
  
  .panel {
    position: absolute; right: 0; bottom: 46px; width: 320px;
    background: #ffffff; color: #1f2937;
    border: 1px solid #e5e7eb; border-radius: 16px;
    box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04);
    padding: 16px; opacity: 0; transform: translateY(8px);
    pointer-events: none; transition: opacity .2s, transform .2s;
  }
  .panel.show { opacity: 1; transform: translateY(0); pointer-events: auto; }
  .panel.align-left { right: auto; left: 0; }
  .panel.align-right { left: auto; right: 0; }
  .panel.align-bottom { bottom: auto; top: 46px; }
  .panel.align-top { top: auto; bottom: 46px; }

  .hd { font-weight: 700; font-size: 14px; margin-bottom: 12px; color: #111827; }
  .rg-hd { color: #dc2626; }
  .fc-hd { color: #b45309; }
  .match-cat.fc-name { text-transform: none; letter-spacing: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; }
  .fc-state { font-size: 11px; color: #4b5563; margin-top: 2px; }
  .fc-state.busy::before { content: ''; display: inline-block; width: 8px; height: 8px; margin-right: 6px; border: 2px solid #f97316; border-right-color: transparent; border-radius: 50%; vertical-align: -1px; animation: fc-spin .8s linear infinite; }
  @keyframes fc-spin { to { transform: rotate(360deg); } }
  .fc-finds { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
  .fc-find { font: 600 10px ui-monospace, Menlo, monospace; background: #fef2f2; color: #b91c1c; border-radius: 4px; padding: 1px 5px; }
  .muted { color: #6b7280; font-size: 13px; line-height: 1.5; margin: 0 0 10px; }
  
  .list { list-style: none; margin: 0 0 14px; padding: 0; max-height: 240px; overflow-y: auto; }
  .match-row {
    display: flex; align-items: flex-start; justify-content: space-between;
    padding: 10px 0; border-bottom: 1px solid #f3f4f6; gap: 12px;
  }
  .match-row:last-child { border-bottom: none; }
  .match-info { flex: 1; min-width: 0; }
  .match-meta { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; flex-wrap: wrap; }
  .match-dot { width: 6px; height: 6px; border-radius: 999px; background: #f97316; flex-shrink: 0; }
  .rg-dot { background: #dc2626; }
  .match-cat { font-size: 9px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.05em; }
  .match-preview { font-size: 12px; line-height: 1.5; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; word-break: break-all; color: #374151; }
  .match-orig { text-decoration: line-through; color: #ef4444; opacity: 0.85; }
  .match-arrow { color: #9ca3af; margin: 0 4px; }
  .match-masked { color: #10b981; font-weight: 600; }

  /* F1: Paste source badge */
  .src-badge { font-size: 9px; font-weight: 600; padding: 1px 5px; border-radius: 4px; }
  .src-badge.paste { background: #fef3c7; color: #92400e; }
  .src-badge.decoy { background: #ede9fe; color: #6d28d9; }

  /* Mode toggle (mask <-> decoy) */
  .mode { display: flex; gap: 4px; background: #f3f4f6; border-radius: 8px; padding: 3px; margin-bottom: 10px; }
  .mode-btn { flex: 1; height: 26px; border: none; border-radius: 6px; background: transparent; color: #6b7280; font-size: 12px; font-weight: 600; cursor: pointer; transition: background-color .15s, color .15s; }
  .mode-btn.active { background: #ffffff; color: #ea580c; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
  .mode-btn:hover:not(.active) { color: #374151; }
  .pro-tag { display: inline-block; margin-inline-start: 4px; padding: 0 5px; border-radius: 4px; background: #fff7ed; color: #c2410c; font-size: 9px; font-weight: 700; line-height: 14px; vertical-align: 1px; }
  .pro-tag.wait { background: #eef2ff; color: #4338ca; font-variant-numeric: tabular-nums; }

  /* Decoy suggestion chips */
  .chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; align-items: center; }
  .chips-label { flex-basis: 100%; font-size: 10px; font-weight: 700; color: #6d28d9; text-transform: uppercase; letter-spacing: .05em; }
  .chip { border: 1px solid #ddd6fe; background: #f5f3ff; color: #5b21b6; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; padding: 3px 8px; border-radius: 999px; cursor: pointer; transition: background-color .15s; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chip:hover { background: #6d28d9; border-color: #6d28d9; color: #fff; }
  .chip-more { background: #f3f4f6; border-color: #e5e7eb; color: #6b7280; font-family: inherit; }
  .chip-more:hover { background: #6b7280; border-color: #6b7280; }
  .match-suggest { background: #ede9fe; color: #6d28d9; }
  .match-suggest:hover { background: #6d28d9; color: #fff; }
  .decoy-dot { background: #6d28d9; }

  /* Restore + copy-restored buttons */
  .reply-options { max-height: 120px; overflow-y: auto; }
  .review-reply, .restore, .rg-copy-restored, .rg-restore-inplace {
    width: 100%; height: 32px; border: 1px solid #e5e7eb; border-radius: 10px;
    background: #ffffff; color: #374151; font-weight: 600; font-size: 12px;
    cursor: pointer; transition: background-color .15s; margin-top: 8px;
  }
  .review-reply:hover, .restore:hover, .rg-copy-restored:hover, .rg-restore-inplace:hover { background: #f9fafb; border-color: #d1d5db; }
  .rg-restore-inplace:disabled { opacity: .7; cursor: default; }
  
  .match-actions { display: flex; gap: 6px; align-items: center; margin-top: 2px; }
  .match-actions button {
    width: 24px; height: 24px; border-radius: 6px; border: none; cursor: pointer;
    font-size: 12px; display: flex; align-items: center; justify-content: center;
    transition: background-color 0.15s, color 0.15s;
  }
  .match-accept { background: #e0f2fe; color: #0369a1; }
  .match-accept:hover { background: #0284c7; color: #fff; }
  .match-dismiss, .rg-skip { background: #f3f4f6; color: #4b5563; }
  .match-dismiss:hover, .rg-skip:hover { background: #e5e7eb; color: #111827; }
  .rg-mask { background: #fee2e2; color: #dc2626; }
  .rg-mask:hover { background: #dc2626; color: #fff; }

  /* F3: Response Guard labels */
  .rg-label { font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.05em; margin: 8px 0 4px; }
  .rg-echo { color: #dc2626; }

  .scrub {
    width: 100%; height: 36px; border: none; border-radius: 10px;
    background: linear-gradient(135deg, #f97316 0%, #ea580c 100%); color: #fff; font-weight: 600; font-size: 13px;
    cursor: pointer; transition: opacity .15s; margin-top: 4px;
    box-shadow: 0 4px 12px rgba(249,115,22,.2);
  }
  .scrub:hover { opacity: 0.9; }
  .scrub:focus-visible { outline: 2px solid #f97316; outline-offset: 2px; }

  
  .ft { margin-top: 12px; font-size: 11px; color: #9ca3af; line-height: 1.4; border-top: 1px solid #f3f4f6; padding-top: 8px; }
  .ft .lock { color: #10b981; }
  .ft a { color: #ea580c; text-decoration: none; font-weight: 600; }
  .ft a:hover { text-decoration: underline; }
  .ft-composer { display: block; width: 100%; margin-top: 8px; height: 28px; border: 1px solid #e5e7eb; border-radius: 8px; background: #f9fafb; color: #374151; font-family: inherit; font-size: 11px; font-weight: 600; cursor: pointer; transition: background-color .15s, border-color .15s; }
  .ft-composer:hover { background: #fff7ed; border-color: #fdba74; color: #ea580c; }
  .toast { position: absolute; right: 0; bottom: 46px; width: max-content; max-width: 280px; background: #111827; color: #fff; font-size: 13px; line-height: 1.4; padding: 10px 12px; border-radius: 10px; box-shadow: 0 12px 30px -10px rgba(0,0,0,.4); opacity: 0; transform: translateY(6px); pointer-events: none; transition: opacity .2s, transform .2s; display: none; }
  .toast.show { display: block; opacity: 1; transform: translateY(0); }
  .toast.align-left { right: auto; left: 0; }
  .toast.below { bottom: auto; top: 46px; }
  @keyframes pulse {
    0%, 100% { box-shadow: 0 6px 20px -6px rgba(239,68,68,.5); }
    50% { box-shadow: 0 6px 28px -4px rgba(239,68,68,.7); }
  }
`;

// Guard: only run once per top-level frame, avoid duplicate injection
if (
  !(window as unknown as { __setherShield?: boolean }).__setherShield
) {
  (window as unknown as { __setherShield?: boolean }).__setherShield = true;
  boot();
}

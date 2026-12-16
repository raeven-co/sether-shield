// Sether Shield — background service worker (MV3).
//
// Responsibilities:
// 1. Listen for keyboard shortcut commands (chrome.commands)
// 2. Forward scan triggers to content scripts via chrome.tabs.sendMessage
// 3. Update toolbar badge text/color based on PII count from content scripts
// 4. Right-click context menu: redact / mask / decoy the selected text
// 5. Grant content scripts access to chrome.storage.session (the restore
//    vault) — memory-only storage that survives tab reloads, never disk
//
// 6. Open the Sether Composer (side panel, or a tab where side panels are
//    unavailable) from the page's shield, the right-click menu, or a shortcut
//
// 7. Open the offscreen page that reads files dropped into chats (on demand)
//
// 8. Sether Pro: check the stored pass, renew it, activate a code from the popup
//
// 9. Free tries of the Pro features: the one place a use is taken (tries.ts)
//
// All detection runs in the content script; the service worker is a thin relay.
// Its one network call is Sether Pro's activation and renewal (requestPass),
// made only once someone pastes an activation code. Free never calls out, and
// no prompt text, file or mapping is ever sent.

import { putComposerInbox, loadTranslations, translate, FILE_PENDING_KEY } from './storage.js';
import { openComposer } from './open-composer.js';
import { isActivationCode, requestPass, shouldRenew, verifyPass, viewOf, type PassClaims, type StoredPro } from './pro.js';
import { FREE_VIEW, PRO_ACCOUNT_URL, PRO_PRICING_URL, PRO_STORAGE_KEY, type ProError, type ProView } from './pro-shared.js';
import { TRIES_STORAGE_KEY, isProFeature, takeTry, tryViewsOf, type TryResult } from './tries.js';

// chrome.storage.session is invisible to content scripts until the trusted
// context (this worker) raises its access level. Runs at top level so it
// re-applies every time MV3 restarts the worker.
try {
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
} catch {
  /* very old Chrome — vault falls back to per-page memory */
}

// ── Context menu (right-click → Sether Shield → …) ────────────────────────────

const MENU_PARENT = 'sether-shield';
const MENU_COMPOSER = 'sether-composer';
const MENU_ACTIONS: Record<string, 'redact' | 'mask' | 'decoy'> = {
  'sether-redact': 'redact',
  'sether-mask': 'mask',
  'sether-decoy': 'decoy',
};
/** Each child item and its message key. */
const MENU_TITLES: [id: string, key: string][] = [
  ['sether-redact', 'ctxRedact'],
  ['sether-mask', 'ctxMask'],
  ['sether-decoy', 'ctxDecoy'],
  [MENU_COMPOSER, 'composerOpenSelection'],
];

/** (Re)create the menu in the language chosen in Sether, not the browser's.
 *  Serialised: install, startup and a language change can overlap, and a
 *  duplicate id throws. */
let menus: Promise<void> = Promise.resolve();
function buildMenus(): Promise<void> {
  menus = menus.then(async () => {
    await loadTranslations();
    await new Promise<void>((resolve) => chrome.contextMenus.removeAll(() => resolve()));
    chrome.contextMenus.create({ id: MENU_PARENT, title: 'Sether Shield', contexts: ['selection'] });
    // Decoys work on Free too (free uses, see tries.ts): the page says when
    // the next one is ready, so the menu needs no Pro mark.
    for (const [id, key] of MENU_TITLES) {
      chrome.contextMenus.create({ id, parentId: MENU_PARENT, title: translate(key), contexts: ['selection'] });
    }
  }).catch(() => {});
  return menus;
}

chrome.runtime.onInstalled.addListener(() => void buildMenus());
chrome.runtime.onStartup.addListener(() => void buildMenus());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  if (changes.settings.oldValue?.language !== changes.settings.newValue?.language) void buildMenus();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === MENU_COMPOSER) {
    // Open first: the gesture does not survive an await.
    void openComposer(tab?.windowId);
    await putComposerInbox(info.selectionText ?? '', tab?.windowId);
    return;
  }
  const mode = MENU_ACTIONS[String(info.menuItemId)];
  if (!mode || !tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, {
      action: 'contextAction',
      mode,
      selectionText: info.selectionText ?? '',
    });
  } catch {
    // Content script not injected on this page — ignore silently.
  }
});

// ── Files checked before they reach a chat ────────────────────────────────────
// Content scripts cannot run the OCR worker, so a hidden offscreen page reads
// the file (offscreen.ts) and hands back its text. Opened on demand, closed
// when idle. The "offscreen" permission shows no warning on install.

const OFFSCREEN_URL = 'offscreen.html';
let offscreenOpening: Promise<void> | null = null;
let offscreenIdle: ReturnType<typeof setTimeout> | undefined;

async function hasOffscreen(): Promise<boolean> {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
    return contexts.length > 0;
  } catch {
    return false;
  }
}

async function ensureOffscreen(): Promise<void> {
  if (await hasOffscreen()) return;
  offscreenOpening ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.DOM_PARSER, chrome.offscreen.Reason.BLOBS],
      justification: 'Reads an image or document on this device to find personal data before it reaches a chat site.',
    })
    .catch((e: unknown) => {
      // Two checks at once: the other one opened it.
      if (!String(e).includes('single offscreen')) throw e;
    })
    .finally(() => {
      offscreenOpening = null;
    });
  await offscreenOpening;
}

function closeOffscreenWhenIdle(): void {
  clearTimeout(offscreenIdle);
  offscreenIdle = setTimeout(() => void chrome.offscreen.closeDocument().catch(() => {}), 120_000);
}

/** Read a file for the page that holds it. Never rejects. */
async function readForPage(message: { name?: unknown; type?: unknown; data?: unknown }): Promise<unknown> {
  try {
    await ensureOffscreen();
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      action: 'readFile',
      name: String(message.name ?? ''),
      type: String(message.type ?? ''),
      data: String(message.data ?? ''),
    });
    return res ?? { ok: false, reason: 'failed' };
  } catch {
    return { ok: false, reason: 'failed' };
  } finally {
    closeOffscreenWhenIdle();
  }
}

// ── Sether Pro ────────────────────────────────────────────────────────────────
// The stored pass is checked here, against the key pinned in pro.ts, every
// time anyone asks: pages, the popup and the Composer never trust storage.

async function readPro(): Promise<StoredPro | null> {
  const raw = (await chrome.storage.local.get(PRO_STORAGE_KEY))[PRO_STORAGE_KEY] as StoredPro | undefined;
  return raw && typeof raw === 'object' && typeof raw.code === 'string' ? raw : null;
}

/** Last verification, so a pass is checked once, not on every question. */
let verified: { payload: string; claims: PassClaims | null } | null = null;

async function claimsOf(stored: StoredPro | null): Promise<PassClaims | null> {
  if (!stored?.payload || !stored.signature || !stored.keyId) return null;
  if (verified?.payload !== stored.payload) {
    let claims: PassClaims | null = null;
    try {
      claims = await verifyPass({ payload: stored.payload, signature: stored.signature, keyId: stored.keyId });
    } catch {
      /* forged, damaged or expired: Free */
    }
    verified = { payload: stored.payload, claims };
  }
  // A pass checked earlier can run out since.
  return verified.claims && verified.claims.exp * 1000 > Date.now() ? verified.claims : null;
}

let renewal: Promise<ProResult> | null = null;

async function currentProView(): Promise<ProView> {
  const stored = await readPro();
  const claims = await claimsOf(stored);
  if (stored && shouldRenew(stored, claims)) renewal ??= exchangeCode(stored.code).finally(() => { renewal = null; });
  return viewOf(stored, claims);
}

type ProResult = { ok: boolean; error?: ProError; view: ProView };

/** Trade a code for a pass and store the outcome. A failed renewal keeps the
 *  pass it had until that runs out; a wrong new code changes nothing. */
async function exchangeCode(code: string): Promise<ProResult> {
  const previous = await readPro();
  const renewing = previous?.code === code;
  const result = await requestPass(code, (input, init) => fetch(input, init));
  let error: ProError | undefined = result.ok ? undefined : result.error;
  let next: StoredPro | null = null;
  if (result.ok) {
    try {
      const claims = await verifyPass(result.pass);
      next = { code, ...result.pass, lastTry: Date.now() };
      if (claims.plan !== 'trial' && claims.plan !== 'pro') error = next.lastError = 'not_pro';
    } catch {
      error = 'failed';
    }
  }
  if (!next && renewing && previous) next = { ...previous, lastTry: Date.now(), lastError: error };
  if (next) await chrome.storage.local.set({ [PRO_STORAGE_KEY]: next });
  const view = await currentProView();
  return error ? { ok: false, error, view } : { ok: true, view };
}

const PRO_ACTIONS = new Set<unknown>(['proStatus', 'openProPage', 'proActivate', 'proCheck', 'proRemove']);

/** Pro messages, answered with sendResponse. Activation and removal come only
 *  from the extension's own pages (the popup), never from a web page. */
function handleProMessage(
  message: { action?: unknown; code?: unknown; page?: unknown },
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
): boolean {
  const fromOwnPage = typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  switch (message.action) {
    case 'proStatus':
      void currentProView().then(sendResponse);
      return true;
    case 'openProPage':
      void chrome.tabs.create({ url: message.page === 'pricing' ? PRO_PRICING_URL : PRO_ACCOUNT_URL });
      return false;
    case 'proActivate': {
      if (!fromOwnPage) return false;
      const code = String(message.code ?? '').trim();
      if (!isActivationCode(code)) {
        void currentProView().then((view) => sendResponse({ ok: false, error: 'invalid', view }));
        return true;
      }
      void exchangeCode(code).then(sendResponse);
      return true;
    }
    case 'proCheck':
      if (!fromOwnPage) return false;
      void readPro().then((stored) =>
        stored ? exchangeCode(stored.code).then(sendResponse) : sendResponse({ ok: true, view: FREE_VIEW }),
      );
      return true;
    case 'proRemove':
      if (!fromOwnPage) return false;
      void chrome.storage.local.remove(PRO_STORAGE_KEY).then(() => sendResponse({ ok: true, view: FREE_VIEW }));
      return true;
    default:
      return false;
  }
}

// A worker start is also when a pass close to its end gets renewed.
void currentProView();

// ── Free tries of the Pro features ────────────────────────────────────────────
// Pages, the popup and the Composer read the counts themselves but take a use
// only through here, one at a time, so two tabs can't spend the same one.
// Local only: Free still never contacts Sether.

let triesQueue: Promise<unknown> = Promise.resolve();

function useTry(feature: unknown): Promise<TryResult> {
  const job = async (): Promise<TryResult> => {
    const now = Date.now();
    const state: unknown = (await chrome.storage.local.get(TRIES_STORAGE_KEY))[TRIES_STORAGE_KEY];
    if (!isProFeature(feature)) return { ok: false, tries: tryViewsOf(state, now) };
    if ((await currentProView()).active) return { ok: true, kind: 'pro', tries: tryViewsOf(state, now) };
    const taken = takeTry(state, feature, now);
    if (!taken) return { ok: false, tries: tryViewsOf(state, now) };
    await chrome.storage.local.set({ [TRIES_STORAGE_KEY]: taken.state });
    return { ok: true, kind: taken.kind, tries: tryViewsOf(taken.state, now) };
  };
  const run = triesQueue.then(job, job);
  triesQueue = run.catch(() => {});
  return run;
}

// ── Keyboard shortcut ─────────────────────────────────────────────────────────

chrome.commands.onCommand.addListener(async (command: string, tab?: chrome.tabs.Tab) => {
  if (command === 'open-composer') {
    void openComposer(tab?.windowId);
    return;
  }
  if (command === 'trigger-scan') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      try {
        await chrome.tabs.sendMessage(tab.id, { action: 'triggerScan' });
      } catch {
        // Content script not injected on this page — ignore silently.
        // This happens on pages not matched by content_scripts.matches.
      }
    }
  }
});

// Relay badge updates from content scripts → toolbar icon
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only accept messages from our own content scripts (not external pages)
  if (sender.id !== chrome.runtime.id) return;
  if (message.target === 'offscreen') return; // for the offscreen page, not us
  if (PRO_ACTIONS.has(message.action)) return handleProMessage(message, sender, sendResponse);
  if (message.action === 'tryUse') {
    // A storage failure answers "nothing taken": the page reads that as a refusal.
    useTry(message.feature).then(sendResponse, () => sendResponse(undefined));
    return true;
  }
  if (message.action === 'checkFile' && sender.tab?.id !== undefined) {
    void readForPage(message).then(sendResponse);
    return true;
  }
  if (message.action === 'cleanInComposer' && sender.tab?.id !== undefined) {
    // Open first: the click's gesture does not survive an await.
    void openComposer(sender.tab.windowId);
    void chrome.storage.session.set({
      [FILE_PENDING_KEY]: { tabId: sender.tab.id, windowId: sender.tab.windowId, at: Date.now() },
    });
    return;
  }
  if (message.action === 'openComposer') {
    void openComposer(sender.tab?.windowId);
    // From the off-site notice: the right-clicked text goes along.
    const text = typeof message.text === 'string' ? message.text.slice(0, 20_000) : '';
    if (text.trim()) void putComposerInbox(text, sender.tab?.windowId);
    return;
  }
  if (message.action === 'updateBadge' && sender.tab?.id) {
    const count = message.count as number;

    chrome.action.setBadgeText({
      text: count > 0 ? String(count) : '',
      tabId: sender.tab.id,
    });

    chrome.action.setBadgeBackgroundColor({
      color: count > 0 ? '#eb7a09' : '#4f46e5',
      tabId: sender.tab.id,
    });
  }
});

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
// This service worker makes ZERO network calls.
// All detection runs in the content script; the service worker is a thin relay.

import { putComposerInbox, loadTranslations, translate } from './storage.js';
import { openComposer } from './open-composer.js';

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
chrome.runtime.onMessage.addListener((message, sender) => {
  // Only accept messages from our own content scripts (not external pages)
  if (sender.id !== chrome.runtime.id) return;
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

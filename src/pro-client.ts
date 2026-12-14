// Sether Pro as seen from a page, the popup or the Composer. Only the
// background worker checks passes and talks to sether.ai; everything else
// asks it, and listens for changes.

import { FREE_VIEW, PRO_STORAGE_KEY, type ProView } from './pro-shared.js';

export async function getProView(): Promise<ProView> {
  try {
    const res = (await chrome.runtime.sendMessage({ action: 'proStatus' })) as ProView | undefined;
    return res && typeof res.active === 'boolean' ? res : FREE_VIEW;
  } catch {
    return FREE_VIEW; // extension reloaded underneath a page
  }
}

/** Calls onChange with the current view now and again whenever it changes:
 *  a new code or pass, or the pass running out while this page is open. */
export function watchPro(onChange: (view: ProView) => void): void {
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const refresh = async (): Promise<void> => {
    const view = await getProView();
    clearTimeout(expiry);
    if (view.active && view.passEndsAt !== null) {
      const wait = Math.min(Math.max(view.passEndsAt - Date.now() + 1000, 1000), 2 ** 31 - 1);
      expiry = setTimeout(() => void refresh(), wait);
    }
    onChange(view);
  };
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[PRO_STORAGE_KEY]) void refresh();
    });
  } catch {
    /* no storage events: the first answer stands */
  }
  void refresh();
}

/** Open sether.ai's account (trial, codes) or pricing page in a new tab. */
export function openProPage(page: 'account' | 'pricing'): void {
  try {
    void chrome.runtime.sendMessage({ action: 'openProPage', page });
  } catch {
    /* extension reloaded underneath a page */
  }
}

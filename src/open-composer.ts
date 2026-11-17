// Opens the Sether Composer. Shared by the background worker (page shield,
// right-click, shortcut) and the popup.

/** Open the composer in the side panel of `windowId`. sidePanel.open() only
 *  works inside a user gesture, so callers invoke this before awaiting
 *  anything. Chrome before 116 has no open(), and a gesture lost in transit
 *  makes it reject: both fall back to the composer in a tab, which works the
 *  same apart from "Add to chat box". Resolves once something is open. */
export async function openComposer(windowId: number | undefined): Promise<void> {
  const inTab = async (): Promise<void> => {
    await chrome.tabs.create({ url: chrome.runtime.getURL('composer.html') }).catch(() => {});
  };
  if (windowId === undefined || typeof chrome.sidePanel?.open !== 'function') return inTab();
  return chrome.sidePanel.open({ windowId }).catch(inTab);
}

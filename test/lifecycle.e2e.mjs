// End-to-end lifecycle test — drives the real unpacked extension in real Chrome.
//
// Covers the two things unit tests cannot reach:
//   1. The allowlist gate. A non-allowlisted origin must get ZERO injected DOM,
//      so a page cannot fingerprint the extension by probing for it.
//   2. Activation without a reload. Adding the current site from the popup must
//      light up the already-open tab, because reloading would destroy the
//      user's in-progress prompt.
//
// Run: npm run test:e2e   (requires Google Chrome installed)

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { grantPro } from './pro-fixture.mjs';

// Defaults to the repo. Set EXT_PATH to an unzipped store package to verify the
// artifact you are about to submit, rather than the working tree it came from.
const EXT = process.env.EXT_PATH
  ? resolve(process.env.EXT_PATH)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_SEL = '#sether-shield-host';
const STYLE_SEL = '#sether-shield-global-styles';

/** Locate Chrome for Testing.
 *
 *  Branded Google Chrome cannot be used here: it hard-refuses
 *  --disable-extensions-except ("not allowed in Google Chrome, ignoring"), so the
 *  extension never loads and every assertion below would vacuously pass.
 *  Install with: npx @puppeteer/browsers install chrome@stable */
function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), '.cache', 'puppeteer'), 'chrome');
  if (!existsSync(root)) return null;
  for (const build of readdirSync(root).sort().reverse()) {
    for (const p of [
      join(root, build, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, build, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, build, 'chrome-linux64', 'chrome'),
    ]) {
      if (existsSync(p)) return p;
    }
  }
  return null;
}

const CHROME = findChrome();
if (!CHROME) {
  console.error('Chrome for Testing not found. Run: npx @puppeteer/browsers install chrome@stable');
  process.exit(1);
}

let pass = 0;
let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}`); }
};

// Minimal page with a contenteditable, standing in for an AI chat composer.
// /chat is closer to the real sites: a paragraph-structured composer, a reply
// thread, and another visible text field (a sidebar search box) ahead of it.
const CHAT_PAGE = `<!doctype html><meta charset=utf-8><title>chat</title>
<input type="text" id="search" placeholder="Search chats">
<div id="thread"></div>
<div id="composer" contenteditable="true" style="min-height:40px"><p><br></p></div>`;
// /send stands in for the site's own send: Enter in the composer or a click on
// its send button records the prompt and clears the box, like a chat UI does.
const SEND_PAGE = `<!doctype html><meta charset=utf-8><title>send</title>
<form id="f"><div id="composer" contenteditable="true" style="min-height:40px"></div>
<button type="button" id="send" data-testid="send-button">Send</button></form>
<script>
window.sent = []; window.keys = [];
const c = document.getElementById('composer');
const send = () => { window.sent.push(c.textContent); c.textContent = ''; };
c.addEventListener('keydown', (e) => {
  window.keys.push(e.key + (e.shiftKey ? '+shift' : ''));
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
document.getElementById('send').addEventListener('click', send);
</script>`;
// /slow never finishes loading, so the content script is not injected yet:
// the stand-in for a tab that was open before the extension was installed.
let slowRes = null;
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (req.url === '/slow') {
    res.write('<!doctype html><meta charset=utf-8><title>slow</title><p>loading');
    slowRes = res;
    return;
  }
  res.end(req.url === '/chat'
    ? CHAT_PAGE
    : req.url === '/send'
      ? SEND_PAGE
      : '<!doctype html><meta charset=utf-8><title>t</title><div id="prompt-textarea" contenteditable="true"></div>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  // Puppeteer's defaults include --disable-extensions, which would silently
  // defeat the whole point of this file.
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox'],
});

/** Grab the MV3 service worker so we can drive chrome.storage as the popup would. */
async function serviceWorker() {
  const t = await browser.waitForTarget((t) => t.type() === 'service_worker', { timeout: 10_000 });
  return t.worker();
}

/** Write the allowlist exactly as the popup's addAllowedSite/removeAllowedSite do. */
async function setAllowedSites(sw, sites) {
  await sw.evaluate(
    (s) => new Promise((r) => chrome.storage.local.set({ siteSettings: { allowedSites: s, defaultsRev: 1 } }, r)),
    sites,
  );
}

const has = (page, sel) => page.evaluate((s) => !!document.querySelector(s), sel);
const countOf = (page, sel) => page.evaluate((s) => document.querySelectorAll(s).length, sel);
const settle = (ms = 900) => new Promise((r) => setTimeout(r, ms));

/** Type PII into the composer and report whether the shield actually flagged it.
 *
 *  This is the load-bearing assertion. Presence of #sether-shield-host proves
 *  nothing: the pre-fix code created it unconditionally and merely hid it. Only a
 *  live detection proves the input listeners are really attached.
 *
 *  Reads the pill, which carries the live match count. Not the panel: the panel
 *  only renders its contents once opened, so it reads empty even on a successful
 *  detection. Not shadowRoot.textContent either, which includes the injected CSS
 *  and the "100% local" footer, so loose matching gives false positives. */
async function detectsPII(page, text) {
  await page.evaluate(() => { document.querySelector('#prompt-textarea').textContent = ''; });
  await page.focus('#prompt-textarea');
  await page.type('#prompt-textarea', text);
  await settle(1400);
  return page.evaluate((s) => {
    const pill = document.querySelector(s)?.shadowRoot?.querySelector('.pill');
    const n = parseInt((pill?.textContent ?? '').trim(), 10);
    return Number.isFinite(n) && n > 0;
  }, HOST_SEL);
}

try {
  const sw = await serviceWorker();
  await grantPro(sw); // decoy and watchlist checks are Pro features

  // ── 1. Off-allowlist origin: nothing injected ───────────────────────────────
  await setAllowedSites(sw, ['https://chatgpt.com']);
  const page = await browser.newPage();
  await page.goto(ORIGIN, { waitUntil: 'domcontentloaded' });
  await settle();

  ok('off-allowlist: no shield host injected', (await has(page, HOST_SEL)) === false);
  ok('off-allowlist: no global styles injected (not fingerprintable)', (await has(page, STYLE_SEL)) === false);

  // ── 2. Add current site from popup: activates WITHOUT a reload ──────────────
  await setAllowedSites(sw, ['https://chatgpt.com', ORIGIN]);
  await settle();

  ok('add site: shield host appears on the open tab, no reload', (await has(page, HOST_SEL)) === true);
  ok('add site: global styles now injected', (await has(page, STYLE_SEL)) === true);
  // The one that actually proves activation rather than mere presence.
  ok('add site: shield is FUNCTIONAL without a reload (listeners attached)',
     (await detectsPII(page, 'email me at jane.doe@example.com ok')) === true);

  // The user's draft must survive activation — reloading would have wiped it.
  await page.evaluate(() => { document.querySelector('#prompt-textarea').textContent = 'draft survives'; });
  await setAllowedSites(sw, ['https://chatgpt.com', ORIGIN, 'https://claude.ai']);
  await settle();
  ok(
    'add site: in-progress prompt not destroyed',
    (await page.evaluate(() => document.querySelector('#prompt-textarea').textContent)) === 'draft survives',
  );

  // ── 3. Idempotency: repeated activation must not duplicate the host ─────────
  ok('activate is idempotent: exactly one shield host', (await countOf(page, HOST_SEL)) === 1);

  // ── 4. Remove site: deactivates in place ───────────────────────────────────
  await setAllowedSites(sw, ['https://chatgpt.com']);
  await settle();

  ok('remove site: shield host removed', (await has(page, HOST_SEL)) === false);
  ok('remove site: global styles removed', (await has(page, STYLE_SEL)) === false);

  // ── 5. Re-add after removal: cleanly comes back ────────────────────────────
  await setAllowedSites(sw, ['https://chatgpt.com', ORIGIN]);
  await settle();

  ok('re-add after removal: shield returns', (await has(page, HOST_SEL)) === true);
  ok('re-add after removal: still exactly one host', (await countOf(page, HOST_SEL)) === 1);

  // ── 6. Detection still works after a deactivate/activate cycle ─────────────
  ok('re-add after removal: detection works again (listeners re-attached)',
     (await detectsPII(page, 'my card is 4111 1111 1111 1111')) === true);

  // ── 7. Off-allowlist, the shield must NOT read the composer ───────────────
  await setAllowedSites(sw, ['https://chatgpt.com']);
  await settle();
  ok('off-allowlist: composer is not scanned', (await detectsPII(page, 'ssn 123-45-6789')) === false);

  // ── 8. Context-menu action: decoy the selected text ────────────────────────
  // Native menus can't be clicked from puppeteer; we enter one step downstream
  // (the SW → content message the menu click produces), which still exercises
  // selection resolution, replacement, vault recording, and the composer write.
  await setAllowedSites(sw, ['https://chatgpt.com', ORIGIN]);
  await settle();

  const tabId = await sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url?.startsWith(origin))?.id ?? null;
  }, ORIGIN);
  ok('ctx: found the test tab from the worker', tabId !== null);

  await page.evaluate(() => {
    const el = document.querySelector('#prompt-textarea');
    el.textContent = 'my email is emory@gmail.com thanks';
    const node = el.firstChild;
    const range = document.createRange();
    range.setStart(node, 12);
    range.setEnd(node, 27); // "emory@gmail.com"
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await sw.evaluate(
    (id) => chrome.tabs.sendMessage(id, { action: 'contextAction', mode: 'decoy', selectionText: 'emory@gmail.com' }),
    tabId,
  );
  await settle();

  const afterDecoy = await page.evaluate(() => document.querySelector('#prompt-textarea').textContent);
  ok('ctx decoy: original email gone from composer', !afterDecoy.includes('emory@gmail.com'));
  ok('ctx decoy: realistic decoy email inserted (reserved example domain)', /@example\.(com|org|net)/.test(afterDecoy));
  ok('ctx decoy: surrounding prompt text untouched',
     afterDecoy.startsWith('my email is ') && afterDecoy.includes('thanks'));
  const decoyEmail = afterDecoy.match(/\S+@example\.\S+/)?.[0] ?? '';

  // ── 9. Restore vault survives a page reload (chrome.storage.session) ───────
  const vault = await sw.evaluate(() => chrome.storage.session.get('sessionVault'));
  const vaultEntries = vault?.sessionVault?.entries ?? {};
  ok('vault: decoy → original persisted to memory-only session storage',
     vaultEntries[decoyEmail]?.o === 'emory@gmail.com');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await settle(1200);

  // Simulate the AI echoing the decoy back after the reload, then restore it
  // through the real panel UI — the exact journey that used to fail.
  await page.evaluate((decoy) => {
    const el = document.querySelector('#prompt-textarea');
    el.textContent = `reply mentions ${decoy} somewhere`;
    el.dispatchEvent(new InputEvent('input', { bubbles: true }));
  }, decoyEmail);
  await settle(1400);

  const restoredText = await page.evaluate(() => {
    const root = document.querySelector('#sether-shield-host')?.shadowRoot;
    if (!root) return 'NO-HOST';
    const pill = root.querySelector('.pill');
    pill.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    const btn = root.querySelector('.restore');
    if (!btn) return 'NO-RESTORE-BTN';
    btn.click();
    return new Promise((r) => setTimeout(() => r(document.querySelector('#prompt-textarea').textContent), 300));
  });
  ok('vault: restore works AFTER a reload (panel → real value back)',
     restoredText === 'reply mentions emory@gmail.com somewhere');

  // ── 10. Watchlist import: per-term action applies live ─────────────────────
  await sw.evaluate(
    (terms) => new Promise((r) => chrome.storage.local.set({ customTerms: terms }, r)),
    [{ id: 'w1', term: 'Raeven Company', action: 'redact', replacement: '[my-company]',
       matchCase: false, wholeWord: true, enabled: true }],
  );
  await settle();

  ok('watchlist: imported term detected while typing',
     (await detectsPII(page, 'we are shipping Raeven Company work today')) === true);

  const afterScrub = await page.evaluate(() => {
    const root = document.querySelector('#sether-shield-host')?.shadowRoot;
    const scrub = root?.querySelector('.scrub');
    if (!scrub) return 'NO-SCRUB-BTN';
    scrub.click();
    return new Promise((r) => setTimeout(() => r(document.querySelector('#prompt-textarea').textContent), 300));
  });
  ok('watchlist: scrub applies the per-file action ([my-company])',
     afterScrub.includes('[my-company]') && !afterScrub.includes('Raeven Company'));

  // ── 11. Decoy after a label is a real decoy, not the old label ────────────
  // Masks (the default before 0.6.1) used to be stored in the same vault
  // aliasFor() reads, so a value scrubbed once came back as its own mask in
  // decoy mode. Labels must not regress that.
  const panelClick = (sel) => page.evaluate((s) => {
    const root = document.querySelector('#sether-shield-host')?.shadowRoot;
    const el = root?.querySelector(s);
    if (!el) return false;
    el.click();
    return true;
  }, sel);
  const promptText = () => page.evaluate(() => document.querySelector('#prompt-textarea').textContent);

  await sw.evaluate(() => chrome.storage.local.set({ settings: { enabled: true, autoRedact: false, aliasMode: false } }));
  await settle();
  ok('label then decoy: email detected', await detectsPII(page, 'contact riley.chen@outlook.com today'));
  await page.evaluate(() => {
    const root = document.querySelector('#sether-shield-host').shadowRoot;
    if (root.querySelector('.panel.show')) return; // section 9 may have left it open
    root.querySelector('.pill').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await settle(300);
  await panelClick('.scrub');
  await settle(400);
  ok('label then decoy: numbered label applied', (await promptText()).includes('[Email 1]'));
  await panelClick('.restore');
  await settle(400);
  ok('label then decoy: restore brings the original back', (await promptText()).includes('riley.chen@outlook.com'));
  await panelClick('.mode-btn[data-mode="decoy"]');
  await settle(200);
  await panelClick('.scrub');
  await settle(400);
  const decoyAfterLabel = await promptText();
  ok('label then decoy: decoy mode inserts a decoy, not the earlier label',
     /\S+@example\.(com|org|net)/.test(decoyAfterLabel) && !decoyAfterLabel.includes('[Email'));

  // ── 12. Right-click keeps edge whitespace of the selection ────────────────
  await page.evaluate(() => {
    const el = document.querySelector('#prompt-textarea');
    el.textContent = 'call Riley Chen tomorrow';
    const range = document.createRange();
    range.setStart(el.firstChild, 5);
    range.setEnd(el.firstChild, 16); // "Riley Chen " incl. trailing space, as a Windows double-click selects
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await sw.evaluate(
    (id) => chrome.tabs.sendMessage(id, { action: 'contextAction', mode: 'decoy', selectionText: 'Riley Chen' }),
    tabId,
  );
  await settle();
  const afterSpace = await promptText();
  ok('ctx: selection with trailing space keeps the space',
     afterSpace.startsWith('call ') && afterSpace.endsWith(' tomorrow') && !afterSpace.includes('Riley') && !/\s{2}/.test(afterSpace));

  // ── 13. Paragraph composer: restore adds no empty paragraph ──────────────
  const H = '#sether-shield-host >>> ';
  // Missing panel button = failed check below, not an aborted run.
  const shieldClick = (pg, sel) => pg.click(H + sel).catch(() => {});
  const chat = await browser.newPage();
  await chat.goto(`${ORIGIN}/chat`, { waitUntil: 'domcontentloaded' });
  await settle(1200);
  const composerText = () => chat.evaluate(() =>
    [...document.querySelector('#composer').children].map((p) => p.textContent.replace(/\u00a0/g, ' ')).join('\n'));
  const chatPanelClick = (sel) => chat.evaluate((s) => {
    const el = document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector(s);
    if (el) el.click(); // programmatic: focus stays in the composer
  }, sel);
  await chat.click('#composer');
  await chat.keyboard.type('email morgan.ade@outlook.com please');
  await settle(1100);
  await shieldClick(chat, '.pill');
  await settle(300);
  await chatPanelClick('.scrub');
  await settle(500);
  await chatPanelClick('.restore');
  await settle(500);
  ok('restore brings the original back in a paragraph composer',
     (await composerText()) === 'email morgan.ade@outlook.com please');
  ok('restore does not append an empty paragraph',
     (await chat.evaluate(() => document.querySelector('#composer').children.length)) === 1);

  // ── 14. Real clicks move focus into the shield: still the composer ────────
  // The page has another visible text field ahead of the composer.
  await chat.click('#composer');
  await chat.keyboard.type(' or quinn.eze@outlook.com');
  await settle(1100);
  await shieldClick(chat, '.pill'); // clicking the composer closed the panel
  await settle(300);
  await shieldClick(chat, '.scrub'); // real click: focus moves into the shield
  await settle(500);
  ok('scrub (real click) edits the composer, not the other visible field',
     !(await composerText()).includes('quinn.eze@outlook.com'));
  await shieldClick(chat, '.restore');
  await settle(500);
  ok('restore (real click) edits the composer, not the other visible field',
     (await composerText()).includes('quinn.eze@outlook.com'));

  // ── 15. Response guard with ChatGPT-shaped nested reply DOM ───────────────
  // Reuses the section 8 decoy for emory@gmail.com (persisted session vault).
  await chat.mouse.click(700, 600); // blank area: closes the panel
  await settle(300);
  await chat.evaluate((decoy) => {
    const wrap = document.createElement('div');
    wrap.setAttribute('data-message-author-role', 'assistant');
    wrap.innerHTML = '<div class="markdown prose"><p></p></div>';
    wrap.querySelector('p').textContent = `I will write to ${decoy} today.`;
    document.getElementById('thread').appendChild(wrap);
  }, decoyEmail);
  await settle(1500);
  const guardText = () => chat.evaluate(() =>
    document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector('.panel.show')?.textContent ?? '');
  ok('guard: opens for a decoy echoed in a reply', /decoys appeared/i.test(await guardText()));
  await chat.click('#search');
  ok('guard: clicking outside closes the automatic notice', (await guardText()) === '');
  await settle(100);
  ok('guard: closing the notice says where the restore buttons went',
     /still restore this reply/i.test(await chat.evaluate(() =>
       document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector('.toast.show')?.textContent ?? '')));
  const restoreHint = () => chat.evaluate(() => {
    const el = document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector('.reply-hint');
    return el?.getClientRects().length ? el.textContent : '';
  });
  ok('guard: a visible hint on the closed Shield contains only the action name',
     (await restoreHint()) === 'Restore a reply');
  await chat.evaluate(() => document.querySelector('#sether-shield-host').shadowRoot.querySelector('.pill').focus());
  await chat.keyboard.press('Enter');
  ok('guard: the restore options can be opened from the keyboard', /Restore options for reply/i.test(await guardText()));
  const replyChoices = () => chat.evaluate(() => Array.from(
    document.querySelector('#sether-shield-host')?.shadowRoot?.querySelectorAll('.panel.show .review-reply') ?? [],
    (button) => button.textContent,
  ));
  ok('guard: reopening offers one action for the nested assistant reply',
     (await replyChoices()).join() === 'Restore options for reply 1');
  await shieldClick(chat, '.review-reply');
  ok('guard: revisiting offers both show and copy',
     /Show real values/.test(await guardText()) && /Copy reply with real values/.test(await guardText()));
  await shieldClick(chat, '.rg-restore-inplace');
  await settle(300);
  ok('guard: show real values restores the reply in place',
     (await chat.evaluate(() => document.getElementById('thread').textContent)).includes('emory@gmail.com'));
  await chat.evaluate(() => document.getElementById('thread').appendChild(document.createElement('span')));
  await settle(1500);
  ok('guard: restored reply is not re-flagged as leaked PII', !/Detected in reply/i.test(await guardText()));
  ok('guard: the hint goes away once the last reply is restored', (await restoreHint()) === '');
  await chat.mouse.click(700, 600);
  await settle(300);
  await chat.click('#composer');
  await chat.keyboard.type(' next question');
  await settle(1500);
  ok('guard: stays closed while the user types the next prompt', (await guardText()) === '');
  await shieldClick(chat, '.pill');
  ok('guard: a restored reply is no longer offered', (await replyChoices()).length === 0);
  await chat.click('#search');

  // ── 15a. The chat re-renders a restored reply ────────────────────────────
  // ChatGPT re-renders a reply's text (stream end, hover, edits): the decoy is
  // back on screen while the reply still carried the restored mark, so it was
  // never offered again and the user had no way back to the real values.
  await chat.evaluate((decoy) => {
    const p = document.querySelector('[data-message-author-role="assistant"] p');
    p.replaceWith(Object.assign(document.createElement('p'), { textContent: `I will write to ${decoy} today.` }));
  }, decoyEmail);
  await settle(1500);
  ok('guard: a re-rendered restored reply gets the hint back', (await restoreHint()) === 'Restore a reply');
  await shieldClick(chat, '.pill');
  ok('guard: a re-rendered restored reply is offered again',
     (await replyChoices()).join() === 'Restore options for reply 1');
  await shieldClick(chat, '.review-reply');
  await shieldClick(chat, '.rg-restore-inplace');
  await settle(300);
  ok('guard: a re-rendered restored reply restores again',
     (await chat.evaluate(() => document.getElementById('thread').textContent)).includes('emory@gmail.com'));
  await chat.click('#search');
  await settle(100);
  ok('guard: the restore tip shows once per page, not on every close',
     await chat.evaluate(() =>
       !document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector('.toast.show')));

  // ── 15b. Response guard with ChatGPT's 2026-10 markup ────────────────────
  // data-message-author-role and .markdown.prose are gone; turns are keyed
  // "…:user" / "…:assistant" and reply text is split into small nodes.
  await chat.mouse.click(700, 600);
  await settle(300);
  await chat.evaluate((decoy) => {
    const at = decoy.indexOf('@');
    const user = document.createElement('div');
    user.setAttribute('data-content-search-unit-key', 'fallback-turn-2:0:user');
    user.textContent = `my email is ${decoy}`;
    const reply = document.createElement('div');
    reply.id = 'reply-2026';
    reply.setAttribute('data-content-search-unit-key', 'fallback-turn-2:1:assistant');
    reply.innerHTML = '<h6 class="sr-only">ChatGPT said:</h6><ol><li><span></span><span></span><span></span></li></ol>';
    const parts = reply.querySelectorAll('span');
    parts[0].textContent = 'Your email is ';
    parts[1].textContent = decoy.slice(0, at);
    parts[2].textContent = `${decoy.slice(at)}.`;
    document.getElementById('thread').append(user, reply);
  }, decoyEmail);
  await settle(1500);
  ok('guard (2026-10 markup): opens for a decoy echoed in a reply', /decoys appeared/i.test(await guardText()));
  await chat.evaluate((alias) => {
    const next = document.createElement('article');
    next.id = 'other-restorable-reply';
    next.setAttribute('data-content-search-unit-key', 'fallback-turn-3:1:assistant');
    next.textContent = `The other reply mentions ${alias}.`;
    document.getElementById('thread').append(next);
  }, decoyEmail);
  await settle(1200);
  await chat.click('#search');
  await shieldClick(chat, '.pill');
  ok('guard: multiple replies can be revisited, newest first, without listing user turns',
     (await replyChoices()).join('|') === 'Restore options for reply 3|Restore options for reply 2');
  await shieldClick(chat, '.review-reply:last-child');
  await shieldClick(chat, '.rg-restore-inplace');
  ok('guard: selecting an older reply leaves the other reply protected',
     (await chat.$eval('#other-restorable-reply', el => el.textContent)).includes(decoyEmail));
  await chat.$eval('#other-restorable-reply', el => el.remove());
  await settle(300);
  ok('guard (2026-10 markup): show real values restores the split reply in place',
     (await chat.evaluate(() => document.getElementById('reply-2026').textContent)).includes('emory@gmail.com'));

  // ── 15c. A decoy phone ending a numbered list item is not a "leak" ───────
  // textContent ran the items together ("…555 0123.2. Call…"), so the next
  // item's number stuck to the decoy and it showed under "Detected in reply".
  await chat.mouse.click(700, 600);
  await settle(300);
  const chatTab = await sw.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url === url)?.id ?? null;
  }, `${ORIGIN}/chat`);
  await chat.evaluate(() => {
    const c = document.querySelector('#composer');
    c.innerHTML = '<p>call 08031234567 later</p>';
    const node = c.querySelector('p').firstChild;
    const range = document.createRange();
    range.setStart(node, 5);
    range.setEnd(node, 16);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await sw.evaluate(
    (id) => chrome.tabs.sendMessage(id, { action: 'contextAction', mode: 'decoy', selectionText: '08031234567' }),
    chatTab,
  );
  await settle();
  const decoyPhone = (await composerText()).match(/0803 555 \d{4}/)?.[0] ?? '';
  ok('list reply: a decoy phone was inserted', decoyPhone !== '');
  await chat.mouse.click(700, 600);
  await settle(300);
  await chat.evaluate((phone) => {
    const reply = document.createElement('div');
    reply.setAttribute('data-content-search-unit-key', 'fallback-turn-3:1:assistant');
    reply.innerHTML = '<ol><li></li><li></li></ol>';
    const [a, b] = reply.querySelectorAll('li');
    a.textContent = `1. Call me on ${phone}.`;
    b.textContent = `2. Call me on ${phone}.`;
    document.getElementById('thread').append(reply);
  }, decoyPhone);
  await settle(1500);
  const listGuard = await guardText();
  ok('list reply: the decoy phone is listed as a decoy', /decoys appeared/i.test(listGuard));
  ok('list reply: the decoy phone is not also flagged as detected', !/Detected in reply/i.test(listGuard));
  await chat.close();

  // ── 15d. Claude and Gemini reply markup ──────────────────────────────────
  // Claude's 2026-10 redesign dropped .font-claude-*: a reply is the
  // [data-testid="assistant-message"] element, and data-is-streaming flips to
  // "false" when it is done. Gemini nests the answer in model-response >
  // message-content. Each runs in a fresh tab so reply numbering starts at 1.
  for (const site of ['claude', 'gemini']) {
    const pg = await browser.newPage();
    await pg.goto(`${ORIGIN}/chat`, { waitUntil: 'domcontentloaded' });
    await settle(1200);
    const panel = () => pg.evaluate(() =>
      document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector('.panel.show')?.textContent ?? '');
    await pg.evaluate((kind, decoy) => {
      document.getElementById('thread').insertAdjacentHTML('beforeend', kind === 'claude'
        ? `<div data-testid="user-message">hello</div>
           <div data-testid="assistant-message" data-is-streaming="true"><h2 class="sr-only">Claude responded</h2>
             <div class="standard-markdown"><p id="answer"></p></div></div>`
        : `<user-query>hello</user-query>
           <model-response><h6 class="cdk-visually-hidden">Gemini said</h6>
             <message-content><div class="markdown markdown-main-panel"><p id="answer"></p></div></message-content></model-response>`);
      document.getElementById('answer').textContent = `Write to ${decoy} today.`;
    }, site, decoyEmail);
    await settle(1500);
    if (site === 'claude') {
      ok('claude: the guard waits while the reply is streaming', (await panel()) === '');
      // The flip alone, with no other change on the page.
      await pg.evaluate(() =>
        document.querySelector('[data-testid="assistant-message"]').setAttribute('data-is-streaming', 'false'));
      await settle(1500);
    }
    ok(`${site}: the guard opens for a decoy echoed in a reply`, /decoys appeared/i.test(await panel()));
    await shieldClick(pg, '.rg-restore-inplace');
    await settle(300);
    ok(`${site}: show real values restores the reply in place`,
       (await pg.$eval('#answer', (el) => el.textContent)).includes('emory@gmail.com'));
    await pg.close();
  }

  // ── 16. Popup makes zero network requests ─────────────────────────────────
  const extId = new URL(sw.url()).host;
  const popup = await browser.newPage();
  const remote = [];
  popup.on('request', (r) => { if (!r.url().startsWith('chrome-extension://')) remote.push(r.url()); });
  await popup.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: 'networkidle0' });
  ok('popup: renders', (await popup.$eval('h1', (e) => e.textContent)) === 'Sether Shield');
  ok('popup: zero network requests (no remote fonts or styles)', remote.length === 0);
  await popup.close();

  const POPUP_URL = `chrome-extension://${extId}/popup.html`;
  const readSites = () => sw.evaluate(() => chrome.storage.local.get('siteSettings').then((v) => v.siteSettings));
  const writeSites = (value) => sw.evaluate((v) => chrome.storage.local.set({ siteSettings: v }), value);
  const reloadPopup = async (pg) => {
    await pg.reload({ waitUntil: 'networkidle0' });
    await settle(400);
  };

  // ── 17. Allowlist migration: grok.x.ai users get grok.com, once ───────────
  // grok.x.ai now redirects to x.ai marketing; Grok chat lives at grok.com.
  const sitesPopup = await browser.newPage();
  await writeSites({ allowedSites: ['https://chatgpt.com', 'https://grok.x.ai', 'https://example.org'] });
  await sitesPopup.goto(POPUP_URL, { waitUntil: 'networkidle0' });
  await settle(400);
  let stored = await readSites();
  ok('grok: a stored grok.x.ai gains grok.com right after it, other sites kept',
     JSON.stringify(stored.allowedSites) ===
       JSON.stringify(['https://chatgpt.com', 'https://grok.x.ai', 'https://grok.com', 'https://example.org']));
  await writeSites({ allowedSites: ['https://chatgpt.com', 'https://grok.x.ai'], defaultsRev: stored.defaultsRev });
  await reloadPopup(sitesPopup);
  ok('grok: removing grok.com after the migration sticks',
     !(await readSites()).allowedSites.includes('https://grok.com'));
  await writeSites({ allowedSites: ['https://claude.ai'] });
  await reloadPopup(sitesPopup);
  ok('grok: a list without grok.x.ai is left as it was',
     JSON.stringify((await readSites()).allowedSites) === '["https://claude.ai"]');
  await sw.evaluate(() => chrome.storage.local.remove('siteSettings'));
  await reloadPopup(sitesPopup);
  ok('grok: fresh-install defaults include grok.com', (await readSites()).allowedSites.includes('https://grok.com'));
  await sitesPopup.close();

  // ── 18. Popup says whether the shield is on for the current tab ───────────
  // The popup reads the active tab of its window, so the web page is brought
  // to the front and the popup (a background tab here) re-rendered.
  await setAllowedSites(sw, ['https://chatgpt.com']);
  await settle();
  const statusPopup = await browser.newPage();
  await statusPopup.goto(POPUP_URL, { waitUntil: 'networkidle0' });
  const statusFor = async (webPage) => {
    await webPage.bringToFront();
    await reloadPopup(statusPopup);
    return statusPopup.evaluate(() => ({
      text: document.getElementById('siteStatus')?.textContent ?? '',
      canAdd: document.getElementById('addThisSiteBtn')?.hidden === false,
    }));
  };
  let status = await statusFor(page);
  ok('status: off-allowlist tab says "Not protected" and offers Add',
     status.text.endsWith('Not protected') && status.canAdd);
  await statusPopup.evaluate(() => document.getElementById('addThisSiteBtn')?.click());
  await settle();
  ok('status: Add from the Home tab turns the open tab on, no reload', (await has(page, HOST_SEL)) === true);
  ok('status: the added site shows in the allowlist', (await readSites()).allowedSites.includes(ORIGIN));
  status = await statusFor(page);
  ok('status: allowlisted tab says "Protected", no Add button', status.text.endsWith('· Protected') && !status.canAdd);
  const savedSettings = await sw.evaluate(() => chrome.storage.local.get('settings').then((v) => v.settings));
  await sw.evaluate((s) => chrome.storage.local.set({ settings: { ...s, enabled: false } }), savedSettings);
  status = await statusFor(page);
  ok('status: protection switched off says "Paused"', status.text.endsWith('· Paused'));
  await sw.evaluate((s) => chrome.storage.local.set({ settings: s }), savedSettings);
  const slow = await browser.newPage();
  await slow.goto(`${ORIGIN}/slow`, { timeout: 1500 }).catch(() => {});
  status = await statusFor(slow);
  ok('status: allowlisted tab without a live content script asks for a reload',
     status.text.endsWith('Reload this page to start'));
  await slow.close();
  await statusPopup.bringToFront();
  await reloadPopup(statusPopup);
  ok('status: extension pages say "Not available on this page"',
     (await statusPopup.evaluate(() => document.getElementById('siteStatus')?.textContent)) === 'Not available on this page');

  // ── 19. Changing the language translates the popup and the panel ─────────
  await setAllowedSites(sw, ['https://chatgpt.com', ORIGIN]); // independent of section 18
  // A history record stored in English (as every record is) and a built-in
  // rule the user renamed: only the shipped names should be translated.
  const savedRules = await sw.evaluate(() => chrome.storage.local.get('customRules').then((v) => v.customRules ?? null));
  await sw.evaluate(async () => {
    const { redactionHistory = [] } = await chrome.storage.local.get('redactionHistory');
    redactionHistory.push({ id: 'legacy-card', pageUrl: 'https://chatgpt.com', category: 'card number',
      redactedValue: '**** **** **** 1111', timestamp: Date.now(), source: 'typed' });
    await chrome.storage.local.set({
      redactionHistory,
      customRules: [{ id: 'builtin-tax-id', name: 'My tax ref', pattern: '\\b\\d{2}-\\d{7}\\b', flags: 'g',
        replacement: '[TAX-ID]', enabled: true, builtIn: true }],
    });
  });
  await settle();
  await statusPopup.select('#langSelect', 'fr');
  await settle(400);
  const frPopup = await statusPopup.evaluate(() => ({
    tabs: [...document.querySelectorAll('.tab-btn')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()),
    sitesTitle: document.querySelector('#panelSites .sec-hd .label')?.textContent,
    builtIn: document.querySelector('.site-default-badge')?.textContent,
    rawKeys: [...document.querySelectorAll('[data-i18n]')].filter((el) => el.textContent === el.dataset.i18n).length,
  }));
  ok('i18n: popup tabs follow the language', JSON.stringify(frPopup.tabs) === JSON.stringify(['🏠 Accueil', '📋 Règles', '🌐 Sites']));
  ok('i18n: Sites tab copy and badges follow the language',
     frPopup.sitesTitle === 'Sites protégés' && frPopup.builtIn === 'intégré');
  ok('i18n: no popup element shows a raw locale key', frPopup.rawKeys === 0);
  const frLists = await statusPopup.evaluate(() => ({
    history: document.querySelector('#historyList .h-item .h-cat span:nth-child(2)')?.textContent,
    rules: [...document.querySelectorAll('.rule-title-txt')].map((e) => e.textContent),
  }));
  ok('i18n: a history record stored in English shows its category translated',
     frLists.history === 'Numéro de carte');
  ok('i18n: built-in rule names follow the language',
     frLists.rules.includes("Numéro d'identification national") && !frLists.rules.includes('National Identification Number'));
  ok('i18n: a renamed built-in rule keeps the name the user gave it',
     frLists.rules.includes('My tax ref') && !frLists.rules.includes('Identifiant employeur / numéro fiscal'));
  const editorName = await statusPopup.evaluate(() => {
    const card = [...document.querySelectorAll('.rule-card')]
      .find((c) => c.querySelector('.rule-title-txt')?.textContent === "Numéro d'identification national");
    card?.querySelector('.rule-edit')?.click();
    const shown = document.getElementById('ruleNameIn').value;
    document.getElementById('saveRuleBtn').click();
    return shown;
  });
  await settle(400);
  const savedIdName = await sw.evaluate(() => chrome.storage.local.get('customRules')
    .then((v) => v.customRules?.find((r) => r.id === 'builtin-national-id')?.name));
  ok('i18n: the rule editor shows the translated built-in name', editorName === "Numéro d'identification national");
  ok('i18n: saving it unchanged keeps the English original, so it still follows the language',
     savedIdName === 'National Identification Number');
  await page.bringToFront();
  ok('i18n: panel still detects after the switch', await detectsPII(page, 'write to bola.ade@outlook.com'));
  const frPanel = await page.evaluate(() => {
    const root = document.querySelector('#sether-shield-host')?.shadowRoot;
    if (!root) return 'NO-HOST';
    if (!root.querySelector('.panel.show')) {
      root.querySelector('.pill').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    }
    return root.querySelector('.panel .hd')?.textContent ?? '';
  });
  ok('i18n: panel header follows the language ("1 élément à nettoyer")', frPanel === '1 élément à nettoyer');
  const frCategory = await page.evaluate(() =>
    document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector('.panel .match-cat')?.textContent ?? '');
  ok('i18n: panel category label follows the language ("E-mail")', frCategory === 'E-mail');
  await statusPopup.select('#langSelect', 'en');
  await settle(400);
  await statusPopup.close();
  await sw.evaluate((r) => (r ? chrome.storage.local.set({ customRules: r }) : chrome.storage.local.remove('customRules')), savedRules);
  await page.mouse.click(5, 5); // close the panel
  await settle(200);

  // ── 20. Response guard: "Mask in reply" masks the echoed value ────────────
  const reply = await browser.newPage();
  await reply.goto(`${ORIGIN}/chat`, { waitUntil: 'domcontentloaded' });
  await settle(1200);
  await reply.click('#composer');
  await reply.evaluate(() => {
    const el = document.querySelector('#composer');
    const dt = new DataTransfer();
    dt.setData('text/plain', 'reach me at kemi.ade@outlook.com');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await settle(300);
  await reply.evaluate(() => {
    const wrap = document.createElement('div');
    wrap.setAttribute('data-message-author-role', 'assistant');
    // Split across nodes, as rendered markdown often is.
    wrap.innerHTML = '<div class="markdown prose"><p>I will write to <b>kemi.ade</b>@outlook.com today.</p></div>';
    document.getElementById('thread').appendChild(wrap);
  });
  await settle(1500);
  const replyGuard = () => reply.evaluate(() =>
    document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector('.panel.show')?.textContent ?? '');
  ok('mask in reply: guard lists the value echoed from a paste', /Echoed from your input \(1\)/.test(await replyGuard()));
  await shieldClick(reply, '.rg-mask');
  await settle(300);
  const maskedReply = await reply.evaluate(() => document.getElementById('thread').textContent);
  ok('mask in reply: the reply shows the mask instead of the value',
     !maskedReply.includes('kemi.ade@outlook.com') && maskedReply.includes('I will write to k•••@o•••.com today.'));
  await settle(1500);
  ok('mask in reply: the masked reply is not flagged again', !/Echoed from your input|Detected in reply/.test(await replyGuard()));
  await reply.close();

  // ── 21. Heads-up lands BEFORE the site sends ──────────────────────────────
  const send = await browser.newPage();
  await send.goto(`${ORIGIN}/send`, { waitUntil: 'domcontentloaded' });
  await settle(1200);
  const sentPrompts = () => send.evaluate(() => window.sent.slice());
  const toastText = () => send.evaluate(() => {
    const t = document.querySelector('#sether-shield-host')?.shadowRoot?.querySelector('.toast');
    return t && t.style.display === 'block' ? t.textContent : '';
  });
  await send.click('#composer');
  await send.keyboard.type('what is the capital of France');
  await send.keyboard.press('Enter');
  await settle(300);
  ok('send: nothing sensitive sends on the first Enter', (await sentPrompts()).length === 1);
  await send.keyboard.type('mail tolu.bello@outlook.com the notes');
  await settle(400);
  await send.keyboard.press('Enter');
  await settle(300);
  ok('send: first Enter with an email is held before the site sends', (await sentPrompts()).length === 1);
  ok('send: the heads-up shows while the prompt is held', /Send again to send it anyway/.test(await toastText()));
  await send.keyboard.press('Enter');
  await settle(300);
  let sentNow = await sentPrompts();
  ok('send: Enter again goes through to the site', sentNow.length === 2 && sentNow[1].includes('tolu.bello@outlook.com'));
  await settle(700); // the site emptied the composer: re-armed
  await send.keyboard.type('and again tolu.bello@outlook.com');
  await send.keyboard.press('Enter');
  await settle(300);
  ok('send: the next prompt with the same email gets its own heads-up', (await sentPrompts()).length === 2);
  await send.keyboard.down('Shift');
  await send.keyboard.press('Enter');
  await send.keyboard.up('Shift');
  ok('send: Shift+Enter (a newline) is never held',
     (await send.evaluate(() => window.keys.at(-1))) === 'Enter+shift' && (await sentPrompts()).length === 2);
  await send.evaluate(() => {
    document.getElementById('composer').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  });
  ok('send: Enter during IME composition reaches the site untouched',
     (await send.evaluate(() => window.keys.at(-1))) === 'Enter');
  await send.click('#send');
  await settle(300);
  ok('send: a click on Send after the heads-up goes through', (await sentPrompts()).length === 3);
  await settle(700);
  await send.click('#composer');
  await send.keyboard.type('my number is +234 803 123 4567');
  await settle(400);
  await send.click('#send');
  await settle(300);
  ok('send: first click on Send with a phone number is held', (await sentPrompts()).length === 3);
  await send.click('#send');
  await settle(300);
  sentNow = await sentPrompts();
  ok('send: second click on Send goes through', sentNow.length === 4 && sentNow[3].includes('+234 803 123 4567'));
  await settle(700);
  await send.click('#composer');
  await send.keyboard.type('ping kunle.ojo@outlook.com');
  await settle(400);
  // Key held down: the second and third keydowns are auto-repeats.
  await send.keyboard.down('Enter');
  await send.keyboard.down('Enter');
  await send.keyboard.down('Enter');
  await send.keyboard.up('Enter');
  await settle(300);
  ok('send: holding Enter down does not slip through on the auto-repeat', (await sentPrompts()).length === 4);
  await send.keyboard.press('Enter');
  await settle(300);
  ok('send: a fresh Enter after the held press goes through', (await sentPrompts()).length === 5);
  await send.close();
} finally {
  slowRes?.end();
  await browser.close();
  server.close();
}

console.log(`\n${fail === 0 ? '✅' : '❌'} lifecycle e2e: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

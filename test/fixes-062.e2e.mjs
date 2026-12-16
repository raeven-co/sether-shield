// 0.6.2 end-to-end regressions, in real Chrome with the unpacked extension.
// Each block reproduces one bug found in the pre-release review and checks
// the fixed behaviour:
//   page:     guard × leaves restore reachable, in-place restore survives the
//             chat app updating its text, right-click masks stay unique,
//             auto-redact does not undo Restore, copied replies leave out
//             screen-reader labels, the pill hint follows the language, the
//             panel and toolbar counts keep up, the send-hold note is on screen
//   composer: double-click Scrub all, whole-word sweep, labels already in the
//             text, Arabic right to left
//   popup:    watchlist rows in the chosen language, Arabic right to left
// Run: npm run test:e2e   (requires Chrome for Testing, see lifecycle.e2e.mjs)

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { grantPro } from './pro-fixture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = process.env.EXT_PATH ? resolve(process.env.EXT_PATH) : ROOT;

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
const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));
// Set SHOT_DIR to keep screenshots of the states a person should eyeball.
const SHOT_DIR = process.env.SHOT_DIR;
const shot = (page, name, opts = {}) => (SHOT_DIR ? page.screenshot({ path: join(SHOT_DIR, name), ...opts }).catch(() => {}) : null);
const fr = JSON.parse(readFileSync(join(ROOT, '_locales/fr/messages.json'), 'utf8'));

const CHAT_PAGE = `<!doctype html><meta charset=utf-8><title>chat</title>
<input type="text" id="search" placeholder="Search chats">
<div id="thread"></div>
<div id="composer" contenteditable="true" style="min-height:40px"><p><br></p></div>`;
const SEND_PAGE = `<!doctype html><meta charset=utf-8><title>send</title>
<div id="composer" contenteditable="true" style="min-height:40px"></div>
<script>
window.sent = [];
const c = document.getElementById('composer');
c.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); window.sent.push(c.textContent); c.textContent = ''; }
});
</script>`;
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(req.url === '/send' ? SEND_PAGE : CHAT_PAGE);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox'],
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker', { timeout: 10_000 });
const sw = await swTarget.worker();
// These checks cover Pro features: a test build trusts this test pass.
await grantPro(sw);
const EXT_ORIGIN = `chrome-extension://${new URL(swTarget.url()).host}`;

const setLocal = (obj) => sw.evaluate((o) => chrome.storage.local.set(o), obj);
const getLocal = (key) => sw.evaluate((k) => chrome.storage.local.get(k).then((v) => v[k]), key);
const vaultKeys = () => sw.evaluate(() =>
  chrome.storage.session.get('sessionVault').then((v) => Object.keys(v.sessionVault?.entries ?? {})));
const tabIdOf = (url) => sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u)?.id ?? null), url);
const badgeOf = (tabId) => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);

// Page helpers: the shield lives in an open shadow root.
const H = '#sether-shield-host >>> ';
const inShield = (page, fn, arg) => page.evaluate((src, a) =>
  new Function('root', 'a', src)(document.querySelector('#sether-shield-host')?.shadowRoot, a), fn, arg);
const panelText = (page) => inShield(page, "return root?.querySelector('.panel.show')?.textContent ?? ''");
const hint = (page) => inShield(page, `
  const el = root?.querySelector('.reply-hint');
  return el && el.getClientRects().length ? el.textContent : '';`);
/** Programmatic click: focus stays in the page's composer, like the lifecycle suite. */
const press = (page, sel) => inShield(page, 'root?.querySelector(a)?.click()', sel);
const composerText = (page) => page.$eval('#composer', (c) => c.textContent.replace(/ /g, ' '));

async function chatPage(path = '/chat') {
  const p = await browser.newPage();
  await p.goto(`${ORIGIN}${path}`, { waitUntil: 'domcontentloaded' });
  await settle(1200);
  return p;
}
async function typeInComposer(page, text) {
  await page.click('#composer');
  await page.keyboard.type(text);
  await settle(1200);
}
/** The site "sends": the prompt becomes a user turn and the box empties. */
async function send(page) {
  await page.evaluate(() => {
    const c = document.getElementById('composer');
    const u = document.createElement('div');
    u.setAttribute('data-message-author-role', 'user');
    u.textContent = c.textContent;
    document.getElementById('thread').append(u);
    c.innerHTML = '<p><br></p>';
    c.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
  await settle(600);
}
/** A person's double-click: two clicks ~120 ms apart at the same spot, the
 *  second with detail 2. The page re-renders in between, which a back-to-back
 *  synthetic pair never gives it time to do. */
async function humanDoubleClick(page, selector) {
  const el = await page.$(selector);
  const box = await el.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down({ clickCount: 1 });
  await page.mouse.up({ clickCount: 1 });
  await settle(120);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
}
async function addReply(page, html) {
  await page.evaluate((h) => document.getElementById('thread').insertAdjacentHTML('beforeend', h), html);
  await settle(1600);
}

try {
  await setLocal({
    siteSettings: { allowedSites: [ORIGIN], defaultsRev: 1 },
    settings: { enabled: true, aliasMode: false },
  });

  // ── 1. × on a decoy row, then restore still reachable ─────────────────────
  const a = await chatPage();
  await typeInComposer(a, 'email morgan.ade@outlook.com please');
  await a.click(`${H}.pill`);
  await settle(300);
  await press(a, '.scrub');
  await settle(500);
  const label = ((await composerText(a)).match(/\[Email \d+\]/) ?? [''])[0];
  ok('setup: the email was scrubbed to a label', label !== '');
  await send(a);
  await a.mouse.click(5, 5);
  await addReply(a, `<div data-message-author-role="assistant"><div class="markdown prose"><p id="ans">I will write to ${label} today.</p></div></div>`);
  ok('guard × : the notice opened for the echoed label, and calls it a label', /labels appeared/i.test(await panelText(a)) && !/decoys appeared/i.test(await panelText(a)));
  await a.click(`${H}.rg-skip`);
  await settle(300);
  ok('guard × : dismissing the only row closes the notice', (await panelText(a)) === '');
  ok('guard × : the shield button still offers "Restore a reply"', (await hint(a)) === 'Restore a reply');
  await a.click(`${H}.pill`);
  await settle(300);
  ok('guard × : the reply is still listed', (await inShield(a, "return root.querySelectorAll('.panel.show .review-reply').length")) === 1);

  // ── 2. In-place restore edits the chat app's own text node ───────────────
  await a.evaluate(() => { window.answerNode = document.getElementById('ans').firstChild; });
  await a.click(`${H}.review-reply`);
  await settle(200);
  await a.click(`${H}.rg-restore-inplace`);
  await settle(300);
  ok('restore: the real value is shown', (await a.$eval('#ans', (p) => p.textContent)) === 'I will write to morgan.ade@outlook.com today.');
  ok('restore: the chat app\'s own text node now holds it (no nodes inserted beside it)',
     await a.evaluate(() => window.answerNode.isConnected && window.answerNode.nodeValue.includes('morgan.ade@outlook.com')
       && document.getElementById('ans').childNodes.length === 1));
  await a.mouse.click(5, 5);
  // The app writes its next update into the node it owns (React does this).
  await a.evaluate((l) => { window.answerNode.nodeValue = `I will write to ${l} today, then call.`; }, label);
  await settle(1600);
  ok('restore: the app\'s update reads cleanly, nothing left behind',
     (await a.$eval('#ans', (p) => p.textContent)) === `I will write to ${label} today, then call.`);
  ok('restore: the reply is offered again after the update', (await hint(a)) === 'Restore a reply');

  // ── 3. Copy with real values leaves out screen-reader labels ─────────────
  await browser.defaultBrowserContext().overridePermissions(ORIGIN, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
  await addReply(a, `<div data-content-search-unit-key="t-9:1:assistant" id="r2"><h6 class="sr-only">ChatGPT said:</h6>
    <div class="markdown"><p>Noted, I will contact ${label}.</p><button>Copy</button></div></div>`);
  ok('copy: the new reply opens the notice by itself', /labels appeared/i.test(await panelText(a)));
  await a.bringToFront();
  await a.click(`${H}.rg-copy-restored`);
  await settle(300);
  const copied = await a.evaluate(() => navigator.clipboard.readText()).catch(() => 'clipboard unavailable');
  ok('copy: only the answer, with the real value', copied === 'Noted, I will contact morgan.ade@outlook.com.');

  // ── 4. The pill hint follows a language change ───────────────────────────
  await a.mouse.click(5, 5);
  await setLocal({ settings: { enabled: true, aliasMode: false, language: 'fr' } });
  await settle(600);
  await a.evaluate(() => document.getElementById('thread').append(document.createElement('span')));
  await settle(1600);
  ok('language: the pill hint is in French', (await hint(a)) === fr.composerReplyTitle.message);
  await setLocal({ settings: { enabled: true, aliasMode: false } });
  await settle(600);
  await a.close();

  // ── 5. Right-click Mask: two emails with one mask stay distinct ──────────
  const b = await chatPage();
  const bTab = await tabIdOf(`${ORIGIN}/chat`);
  for (const email of ['john@gmail.com', 'jane@gmail.com']) {
    await b.evaluate((value) => {
      const c = document.querySelector('#composer');
      const p = c.querySelector('p:last-child') ?? c;
      p.textContent = (p.textContent.trim() ? `${p.textContent} ` : '') + `${value} x`;
      const node = p.firstChild;
      const start = node.nodeValue.indexOf(value);
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + value.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      c.focus();
    }, email);
    await sw.evaluate((id, value) => chrome.tabs.sendMessage(id, { action: 'contextAction', mode: 'mask', selectionText: value }), bTab, email);
    await settle(500);
  }
  const masked = await composerText(b);
  ok('mask: the first email is masked', masked.includes('j•••@g•••.com'));
  ok('mask: the second, same-mask email gets a label instead', /\[Email \d+\]/.test(masked) && !masked.includes('jane'));
  await b.click(`${H}.pill`);
  await settle(300);
  await press(b, '.restore');
  await settle(500);
  const unmasked = await composerText(b);
  ok('mask: restore brings back both, each to itself', unmasked.includes('john@gmail.com') && unmasked.includes('jane@gmail.com'));
  await b.close();

  // ── 6. Auto-redact does not undo Restore ─────────────────────────────────
  await setLocal({ settings: { enabled: true, aliasMode: false, autoRedact: true } });
  const c = await chatPage();
  await typeInComposer(c, 'mail ada.obi@outlook.com now');
  await settle(2600);
  ok('auto-redact: the email was scrubbed on its own', !(await composerText(c)).includes('ada.obi@outlook.com'));
  await c.click(`${H}.pill`);
  await settle(300);
  await press(c, '.restore');
  await settle(3200);
  ok('auto-redact: Restore originals sticks (no re-scrub with no typing)', (await composerText(c)).includes('ada.obi@outlook.com'));
  await setLocal({ settings: { enabled: true, aliasMode: false } });
  await c.close();

  // ── 7. Panel restore count and toolbar badge keep up ─────────────────────
  const d = await chatPage();
  const dTab = await tabIdOf(`${ORIGIN}/chat`);
  await typeInComposer(d, 'ring tolu.bade@outlook.com');
  ok('badge: counts the finding', (await badgeOf(dTab)) === '1');
  await d.click(`${H}.pill`);
  await settle(300);
  await press(d, '.match-dismiss');
  await settle(600);
  ok('badge: clears when the finding is dismissed', (await badgeOf(dTab)) === '');
  await d.evaluate(() => { document.getElementById('composer').innerHTML = '<p><br></p>'; });
  await d.click('#composer');
  await d.keyboard.type('ring kemi.adu@outlook.com');
  await settle(1200);
  await d.click(`${H}.pill`); // clicking into the composer closed the panel
  await settle(300);
  await press(d, '.scrub');
  await settle(600);
  ok('panel: the restore button counts the scrub', /\(1\)/.test(await inShield(d, "return root.querySelector('.panel.show .restore')?.textContent ?? ''")));
  await send(d);
  await settle(800);
  ok('panel: once the prompt is sent, the stale restore button is gone',
     (await inShield(d, "return !!root.querySelector('.panel.show .restore')")) === false);
  await d.close();

  // ── 8. Send-hold note on screen with the pill at the top ─────────────────
  await setLocal({ shieldPosition: { side: 'right', top: 8 } });

  // With the pill at the top the panel opens downward, so when a row goes
  // the next one slides up under the pointer: a double-click on × must not
  // dismiss that one too.
  const g = await chatPage();
  await typeInComposer(g, 'ring femi.oke@outlook.com or bisi.oke@outlook.com');
  await g.click(`${H}.pill`);
  await settle(300);
  const rowsBefore = await inShield(g, "return root.querySelectorAll('.panel.show .match-row').length");
  await humanDoubleClick(g, `${H}.match-dismiss`);
  await settle(400);
  ok('panel: double-click × dismisses one finding, not the next one too',
     rowsBefore === 2 && (await inShield(g, "return root.querySelectorAll('.panel.show .match-row').length")) === 1);
  await g.close();

  const e = await chatPage('/send');
  await e.click('#composer');
  await e.keyboard.type('reach me at sola.ige@outlook.com');
  await settle(1200);
  await e.keyboard.press('Enter');
  await settle(400);
  const toast = await inShield(e, `
    const t = root.querySelector('.toast.show');
    if (!t) return null;
    const r = t.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, width: r.width, vh: innerHeight };`);
  ok('send-hold: the send was held', (await e.evaluate(() => window.sent.length)) === 0);
  ok('send-hold: the note is fully on screen', !!toast && toast.top >= 0 && toast.bottom <= toast.vh);
  ok('send-hold: the note is readable width, not pill width', !!toast && toast.width >= 160);
  await shot(e, 'toast-top.png');
  await sw.evaluate(() => chrome.storage.local.remove('shieldPosition'));
  await e.close();

  // ── 9. Composer: double-click, sweep, labels already in the text ─────────
  const comp = await browser.newPage();
  await comp.goto(`${EXT_ORIGIN}/composer.html`, { waitUntil: 'domcontentloaded' });
  await settle(800);
  const typeDraft = async (text) => {
    await comp.$eval('#draft', (el) => { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await comp.click('#draft');
    await comp.keyboard.type(text);
    await settle(400);
  };
  const draft = () => comp.$eval('#draft', (el) => el.value);
  await typeDraft('My name is Chidi Okafor, email chidi.okafor@gmail.com, phone 08031234567.');
  await comp.click('#protectBtn');
  await settle(300);
  await comp.click('#restoreBtn');
  await settle(300); // Scrub all reappears with the re-render
  await humanDoubleClick(comp, '#protectBtn');
  await settle(400);
  ok('composer: double-click Scrub all leaves a clean prompt',
     /^My name is \[Name \d+\], email \[Email \d+\], phone \[Phone \d+\]\.$/.test(await draft()));

  // One ✓ also sweeps the values already in the vault, so every row goes and
  // Restore originals slides up under the pointer: the second click must not hit it.
  await comp.click('#restoreBtn');
  await settle(300);
  await humanDoubleClick(comp, '#findings .match-row .match-accept');
  await settle(400);
  ok('composer: double-click on a row ✓ does not undo the scrub',
     /^My name is \[Name \d+\], email \[Email \d+\], phone \[Phone \d+\]\.$/.test(await draft()));

  // The heads-up holds the first Copy; only a deliberate second click goes through.
  await typeDraft('send it to wale.ade@outlook.com');
  await humanDoubleClick(comp, '#copyBtn');
  await settle(300);
  ok('composer: double-click Copy is still held by the heads-up',
     (await comp.$eval('#notice', (n) => (n.hidden ? '' : n.textContent))).includes('sensitive item'));

  await typeDraft('My name is Mark.');
  await comp.click('#protectBtn');
  await settle(300);
  await typeDraft('Ask Mark in Marketing to write to ola.ade@gmail.com');
  await comp.click('#protectBtn');
  await settle(300);
  const swept = await draft();
  ok('composer: the sweep replaces "Mark" but not inside "Marketing"',
     /^Ask \[Name \d+\] in Marketing to write to \[Email \d+\]$/.test(swept));

  const keys = await vaultKeys();
  let free = 1;
  while (keys.includes(`[Name ${free}]`)) free++;
  await typeDraft(`Earlier you said [Name ${free}] should call. My name is Bola Ade.`);
  await comp.click('#protectBtn');
  await settle(300);
  const reused = await draft();
  ok('composer: a label already in the text is not handed to a new name',
     reused.startsWith(`Earlier you said [Name ${free}] should call.`) && !reused.endsWith(`[Name ${free}].`) && /\[Name \d+\]\.$/.test(reused));

  // ── 10. Arabic reads right to left; popup watchlist rows follow the language
  await setLocal({ settings: { enabled: true, aliasMode: false, language: 'ar' } });
  await comp.reload({ waitUntil: 'domcontentloaded' });
  await settle(600);
  ok('composer: Arabic sets dir=rtl and lang=ar',
     (await comp.evaluate(() => [document.documentElement.dir, document.documentElement.lang].join())) === 'rtl,ar');
  // Both layers must resolve the same way, paragraph by paragraph, or the marks drift.
  const directions = () => comp.evaluate(() => ['draft', 'highlight'].map((id) => {
    const s = getComputedStyle(document.getElementById(id));
    return `${s.direction}/${s.unicodeBidi}`;
  }).join());
  ok('composer: an English prompt in the Arabic UI reads left to right, highlights included',
     (await directions()) === 'ltr/plaintext,ltr/plaintext');
  await shot(comp, 'composer-ar.png');
  await typeDraft('اسمي هو Bola Ade');
  ok('composer: an Arabic prompt reads right to left, highlights included',
     (await directions()) === 'rtl/plaintext,rtl/plaintext');
  await shot(comp, 'composer-ar-arabic-text.png');
  const pop = await browser.newPage();
  await pop.setViewport({ width: 360, height: 900 }); // the toolbar popup's size
  await pop.goto(`${EXT_ORIGIN}/popup.html`, { waitUntil: 'networkidle0' });
  await settle(400);
  ok('popup: Arabic sets dir=rtl', (await pop.evaluate(() => document.documentElement.dir)) === 'rtl');
  await shot(pop, 'popup-ar.png');
  await setLocal({
    settings: { enabled: true, aliasMode: false, language: 'fr' },
    customTerms: [{ id: 't1', term: 'Projet Falcon', action: 'decoy', matchCase: false, wholeWord: true, enabled: true }],
  });
  await pop.reload({ waitUntil: 'networkidle0' });
  await settle(400);
  ok('popup: watchlist rows are in the chosen language',
     (await pop.evaluate(() => document.body.textContent)).includes(fr.termAutoReplacement.message));
  ok('popup: French sets dir=ltr, lang=fr',
     (await pop.evaluate(() => [document.documentElement.dir, document.documentElement.lang].join())) === 'ltr,fr');
  await setLocal({ settings: { enabled: true, aliasMode: false }, customTerms: [] });
  await pop.close();
  await comp.close();

  // ── 11. Removing the site clears its toolbar badge ───────────────────────
  const f = await chatPage();
  const fTab = await tabIdOf(`${ORIGIN}/chat`);
  await typeInComposer(f, 'ring yemi.ola@outlook.com');
  ok('teardown: badge counts before the site is removed', (await badgeOf(fTab)) === '1');
  await setLocal({ siteSettings: { allowedSites: [], defaultsRev: 1 } });
  await settle(900);
  ok('teardown: badge cleared when the site leaves the allowlist', (await badgeOf(fTab)) === '');
  await f.close();
} catch (err) {
  fail++;
  console.log(`FAIL  run aborted: ${err?.stack ?? err}`);
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${fail ? '❌' : '✅'} fixes-062 e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

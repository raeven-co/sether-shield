// Free tries of the Pro features (0.7.1), end to end in real Chrome with the
// unpacked extension and no Pro: each Pro feature works 5 times free, then
// once every 24 hours, counted on this device only.
//
//   page:     decoys take one use per prompt (Decoy all, a row, a second
//             value in the same prompt costs nothing), the next prompt its
//             own; the 5th says it was the last; then the countdown; the
//             daily use after 24 h; a double click costs one; right-click
//             decoys; the in-page file check takes one use per file, the 5th
//             says it was the last, a file too large to read costs nothing,
//             and spent, the file is held until the user decides
//   Composer: decoys one use per draft (a double click one), a file one use
//   popup:    the meter, toggles switch on without a use, saving a rule and
//             importing a watchlist take one, editing a rule and a file with
//             nothing usable none
//   privacy:  no network request from the worker or any extension page
// Pro (never counted) and the spent state everywhere are in pro.e2e.mjs.
// Run: node test/build-test.mjs && node test/tries.e2e.mjs

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = process.env.EXT_PATH ? resolve(process.env.EXT_PATH) : ROOT;

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), '.cache', 'puppeteer'), 'chrome');
  if (!existsSync(root)) return null;
  for (const build of readdirSync(root).sort().reverse()) {
    for (const p of [
      join(root, build, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, build, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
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
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail === undefined ? '' : `  (${JSON.stringify(detail)})`}`); }
};
const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));
const SHOT_DIR = process.env.SHOT_DIR;
const shot = (page, name) => (SHOT_DIR ? page.screenshot({ path: join(SHOT_DIR, name), fullPage: true }).catch(() => {}) : null);
const raw = JSON.parse(readFileSync(join(ROOT, '_locales', 'en', 'messages.json'), 'utf8'));
/** An English message with its placeholders filled in, as the extension shows it. */
const en = (key, ...subs) => {
  const entry = raw[key];
  let text = entry.message;
  for (const [name, ph] of Object.entries(entry.placeholders ?? {})) {
    const i = Number(ph.content.slice(1)) - 1;
    text = text.replace(`$${name}$`, subs[i] ?? '');
  }
  return text;
};
const DECOYS = en('tryFeatureDecoy');
const FILES = en('tryFeatureFiles');
const RULES = en('tryFeatureRules');
const WATCHLIST = en('tryFeatureWatchlist');
const H = 24 * 3_600_000;

// ── A chat page with a box and an attach input ────────────────────────────────
const CHAT_PAGE = `<!doctype html><meta charset=utf-8><title>chat</title>
<div id="composer" contenteditable="true" style="min-height:40px"></div>
<input type="file" id="attach" multiple>
<script>
  window.received = [];
  document.getElementById('attach').addEventListener('change', (e) => { for (const f of e.target.files) window.received.push(f.name); });
</script>`;
const site = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(CHAT_PAGE); });
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${site.address().port}`;

// A blank PNG: the check finds nothing in it and hands it on.
function png(width = 40, height = 20) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height, 255); for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const tmp = mkdtempSync(join(tmpdir(), 'sether-tries-'));
const PNG_PATH = join(tmp, 'screenshot.png');
writeFileSync(PNG_PATH, png());

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox'],
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker', { timeout: 10_000 });
const sw = await swTarget.worker();
const EXT_ORIGIN = `chrome-extension://${new URL(swTarget.url()).host}`;
const swRequests = [];
let watchingWorker = false;
try {
  const cdp = await swTarget.createCDPSession();
  cdp.on('Network.requestWillBeSent', (e) => swRequests.push(e.request.url));
  await cdp.send('Network.enable');
  watchingWorker = true;
} catch (e) {
  console.log(`note: could not watch the worker's requests (${e.message})`);
}
/** Requests from extension pages to anywhere but the extension itself. */
const pageRequests = [];
const watchRequests = (page) =>
  page.on('request', (r) => {
    const u = r.url();
    if (!/^(chrome-extension|data|blob):/.test(u)) pageRequests.push(u);
  });

const setLocal = (o) => sw.evaluate((x) => chrome.storage.local.set(x), o);
const removeLocal = (k) => sw.evaluate((key) => chrome.storage.local.remove(key), k);
const getLocal = (k) => sw.evaluate((key) => chrome.storage.local.get(key).then((r) => r[key]), k);
const used = async (feature) => (await getLocal('proTries'))?.[feature]?.used ?? 0;
const inShadow = (page, hostId, src) => page.evaluate((id, s) => new Function('root', s)(document.getElementById(id)?.shadowRoot), hostId, src);
const panel = (page, src) => inShadow(page, 'sether-shield-host', src);
const clickInPanel = (page, selector) => panel(page, `root.querySelector('.panel.show ${selector}')?.click()`);
const decoyTag = (page) => panel(page, "return root.querySelector('.panel.show .mode-btn[data-mode=\"decoy\"] .pro-tag')?.textContent ?? null");
const waitTitle = (page) => inShadow(page, 'sether-shield-notice', "return root?.querySelector('.swc-title')?.textContent ?? null");
/** Toasts change fast: collect every one shown from now on. */
async function watchToasts(page) {
  await page.evaluate(() => {
    window.__toasts = [];
    const el = document.getElementById('sether-shield-host').shadowRoot.querySelector('.toast');
    new MutationObserver(() => { if (el.textContent) window.__toasts.push(el.textContent); }).observe(el, { childList: true, characterData: true, subtree: true });
  });
}
const toasts = (page) => page.evaluate(() => window.__toasts ?? []);

async function chatPage() {
  const p = await browser.newPage();
  await p.goto(`${ORIGIN}/chat`, { waitUntil: 'domcontentloaded' });
  await settle(1200);
  await watchToasts(p);
  return p;
}
async function typeInto(page, text) {
  await page.click('#composer');
  await page.keyboard.type(text);
  await settle(1200);
}
async function clearBox(page) {
  await page.click('#composer');
  await page.keyboard.down('Meta');
  await page.keyboard.press('a');
  await page.keyboard.up('Meta');
  await page.keyboard.press('Backspace');
  await page.evaluate(() => { const b = document.getElementById('composer'); if (b.textContent) { b.textContent = ''; b.dispatchEvent(new InputEvent('input', { bubbles: true })); } });
  await settle(1200);
}
const editorText = (page) => page.evaluate(() => document.getElementById('composer').innerText);
async function openPanel(page) {
  if (await panel(page, "return !!root.querySelector('.panel.show')")) return;
  await page.click('#sether-shield-host >>> .pill');
  await settle(400);
}
const text = (page, sel) => page.$eval(sel, (n) => n.textContent.trim()).catch(() => null);
const visible = (page, sel) => page.$eval(sel, (n) => n.getClientRects().length > 0).catch(() => false);
async function waitFor(fn, timeout = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return true;
    await settle(200);
  }
  return false;
}

try {
  await setLocal({
    siteSettings: { allowedSites: [ORIGIN], defaultsRev: 1 },
    settings: { enabled: true, aliasMode: false, checkFiles: false },
  });
  await removeLocal('proTries');
  await settle(300);

  // ── The page: decoys ────────────────────────────────────────────────────────
  const a = await chatPage();
  await typeInto(a, 'Email ada.obi@outlook.com today');
  await openPanel(a);
  ok('page: Decoy shows 5 free uses', (await decoyTag(a)) === en('tryTagLeft', '5'), await decoyTag(a));
  await clickInPanel(a, '.mode-btn[data-mode="decoy"]');
  await settle(400);
  ok('page: Decoy mode switches on with a free use ready', (await getLocal('settings'))?.aliasMode === true);
  ok('page: switching it on takes no use', (await used('decoy')) === 0);
  ok('page: no countdown card', (await waitTitle(a)) === null);
  await shot(a, 'tries-page-5-free.png');
  await clickInPanel(a, '.scrub');
  await settle(900);
  const first = await editorText(a);
  ok('page: Decoy all puts in a decoy', !first.includes('ada.obi@outlook.com') && !first.includes('[Email') && /@/.test(first), first);
  ok('page: and takes one use', (await used('decoy')) === 1, await getLocal('proTries'));
  ok('page: and says one use covers the prompt', (await toasts(a)).includes(en('tryUsedDecoy', '1', '5')), await toasts(a));

  // A second value in the same prompt rides on the same use.
  await a.keyboard.type(' and lena.ruiz@proton.me');
  await settle(1300);
  await openPanel(a);
  await clickInPanel(a, '.match-accept');
  await settle(900);
  const second = await editorText(a);
  ok('page: a second value in the same prompt is decoyed too', !second.includes('lena.ruiz@proton.me') && !second.includes('[Email'), second);
  ok('page: for the same one use', (await used('decoy')) === 1, await getLocal('proTries'));

  // Sent (the box empties): the next prompt takes its own.
  await clearBox(a);
  await typeInto(a, 'Email kofi.mensah@gmail.com later');
  await openPanel(a);
  ok('page: the tag counts down to 4', (await decoyTag(a)) === en('tryTagLeft', '4'), await decoyTag(a));
  await clickInPanel(a, '.scrub');
  await settle(900);
  ok('page: the next prompt takes the next use', (await used('decoy')) === 2, await getLocal('proTries'));

  // A double click asks twice before the first answer: still one use.
  await clearBox(a);
  await typeInto(a, 'Email bisi.ade@gmail.com later');
  await openPanel(a);
  await panel(a, "const b = root.querySelector('.panel.show .scrub'); b.click(); b.click();");
  await settle(1200);
  const doubled = await editorText(a);
  ok('page: a double click decoys the prompt', !doubled.includes('bisi.ade@gmail.com') && !doubled.includes('[Email'), doubled);
  ok('page: and costs one use', (await used('decoy')) === 3, await getLocal('proTries'));

  // The fifth: the last welcome use, then the countdown.
  await setLocal({ proTries: { decoy: { used: 4, last: Date.now() - 60_000 } } });
  await clearBox(a);
  await typeInto(a, 'Email amara.eze@yahoo.com now');
  await openPanel(a);
  ok('page: one free use left', (await decoyTag(a)) === en('tryTagLeftOne'), await decoyTag(a));
  await clickInPanel(a, '.scrub');
  await settle(900);
  ok('page: the 5th is a decoy', !(await editorText(a)).includes('amara.eze@yahoo.com') && !(await editorText(a)).includes('[Email'));
  ok('page: and says it was the last of 5', (await toasts(a)).includes(en('tryUsedLast', DECOYS, '5')), await toasts(a));
  await clearBox(a);
  await typeInto(a, 'Email tunde.bello@outlook.com now');
  await openPanel(a);
  ok('page: then Decoy shows the wait', /^⏳ 2[34]h \d{1,2}m$/.test((await decoyTag(a)) ?? ''), await decoyTag(a));
  ok('page: and the panel offers labels', (await panel(a, "return root.querySelector('.panel.show .scrub')?.textContent ?? ''")) === en('scrubPrompt'));
  await clickInPanel(a, '.scrub');
  await settle(900);
  ok('page: Scrub all labels it', (await editorText(a)).includes('[Email 1]'), await editorText(a));
  ok('page: nothing more is taken', (await used('decoy')) === 5);
  await clickInPanel(a, '.match-suggest');
  await clearBox(a);
  await typeInto(a, 'Email ife.adeyemi@gmail.com now');
  await openPanel(a);
  await clickInPanel(a, '.match-suggest');
  await settle(400);
  ok('page: Pick a decoy shows the countdown card', (await waitTitle(a)) === en('tryWaitDecoy'), await waitTitle(a));
  const card = await inShadow(a, 'sether-shield-notice', `const q = (s) => root.querySelector(s)?.textContent ?? null;
    return { brand: q('.swc-brand'), when: q('.swc-when'), left: q('.swc-left'), keep: q('.swc-keep'), note: q('.swc-note'),
             demo: q('.swc-demo'), role: root.querySelector('.swc')?.getAttribute('role') };`);
  ok('page card: says whose it is', card?.brand === 'Sether Shield', card);
  ok('page card: when it is back, as a time of day', /^Back (today|tomorrow) at \d{1,2}:\d\d\s?[AP]M$/.test(card?.when ?? ''), card?.when);
  ok('page card: and a live wait', /^in 2[34]h \d{1,2}m$/.test(card?.left ?? ''), card?.left);
  ok('page card: what keeps working', card?.keep === en('tryKeepDecoy'), card?.keep);
  ok('page card: what the trial asks', card?.note === en('tryTrialNote'), card?.note);
  ok('page card: the swap, with made-up names', card?.demo === 'Maya Chen→Lena Fischer', card?.demo);
  ok('page card: announced once', card?.role === 'status', card?.role);
  // Panel is still open: the card must sit beside/above it, not on top of it.
  const overlap = await a.evaluate(() => {
    const panel = document.getElementById('sether-shield-host')?.shadowRoot?.querySelector('.panel.show');
    const cardEl = document.getElementById('sether-shield-notice')?.shadowRoot?.querySelector('.pos');
    if (!panel || !cardEl) return { ok: false, why: 'missing' };
    const p = panel.getBoundingClientRect();
    const c = cardEl.getBoundingClientRect();
    const hit = !(c.right <= p.left || c.left >= p.right || c.bottom <= p.top || c.top >= p.bottom);
    return { ok: !hit, panel: { l: p.left, r: p.right, t: p.top, b: p.bottom }, card: { l: c.left, r: c.right, t: c.top, b: c.bottom } };
  });
  ok('page card: does not overlap the open panel', overlap?.ok === true, overlap);
  await shot(a, 'tries-page-countdown.png');
  // Keyboard focus keeps the card past its 20 s.
  await inShadow(a, 'sether-shield-notice', "root.querySelector('.swc-trial').focus()");
  await a.evaluate(() => new Promise((r) => setTimeout(r, 21_000)));
  ok('page card: stays while focused', (await waitTitle(a)) === en('tryWaitDecoy'));
  await a.evaluate(() => document.getElementById('sether-shield-notice')?.remove());

  // 24 hours on: the daily use.
  await setLocal({ proTries: { decoy: { used: 5, last: Date.now() - H - 1000 } } });
  await settle(600);
  await clearBox(a);
  await typeInto(a, 'Email chidi.obi@outlook.com now');
  await openPanel(a);
  ok('page: after 24 h, one free use today', (await decoyTag(a)) === en('tryTagToday'), await decoyTag(a));
  await clickInPanel(a, '.scrub');
  await settle(900);
  ok('page: the daily use puts in a decoy', !(await editorText(a)).includes('chidi.obi@outlook.com') && !(await editorText(a)).includes('[Email'));
  ok('page: and says the next is in 24 hours', (await toasts(a)).includes(en('tryUsedDaily', DECOYS)), await toasts(a));
  const daily = (await getLocal('proTries'))?.decoy;
  ok('page: the wait restarts from this use', daily?.used === 5 && Date.now() - daily.last < 10_000, daily);
  await a.close();

  // Right-click "Swap for a decoy" with uses left
  await setLocal({ proTries: {} });
  const b = await chatPage();
  await typeInto(b, 'Call Ngozi tomorrow');
  const tabId = await sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u)?.id), `${ORIGIN}/chat`);
  await b.evaluate(() => {
    const node = document.getElementById('composer').firstChild;
    const r = document.createRange(); r.setStart(node, 5); r.setEnd(node, 10);
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await sw.evaluate((id) => chrome.tabs.sendMessage(id, { action: 'contextAction', mode: 'decoy', selectionText: 'Ngozi' }).catch(() => null), tabId);
  await settle(700);
  ok('right-click: Swap for a decoy works on Free', !(await editorText(b)).includes('Ngozi'), await editorText(b));
  ok('right-click: one use', (await used('decoy')) === 1);
  await b.close();

  // ── The page: the file check ────────────────────────────────────────────────
  await setLocal({ settings: { enabled: true, aliasMode: false, checkFiles: true }, proTries: {} });
  await settle(300);
  const c = await chatPage();
  await (await c.$('#attach')).uploadFile(PNG_PATH);
  ok('file check: a clean file is checked, then reaches the site', await waitFor(async () => (await c.evaluate(() => window.received)).includes('screenshot.png')));
  ok('file check: one use for the check', (await used('files')) === 1, await getLocal('proTries'));
  ok('file check: and says so', (await toasts(c)).includes(en('tryUsedWelcome', FILES, '1', '5')), await toasts(c));
  // The input still holds the last file: a second pick of the same one fires no change.
  const pick = async (path) => {
    await c.evaluate(() => { window.received = []; document.getElementById('attach').value = ''; });
    await (await c.$('#attach')).uploadFile(path);
  };

  // Too large to read: no use taken (the check could not read it anyway).
  const BIG_PATH = join(tmp, 'notes.txt');
  writeFileSync(BIG_PATH, Buffer.alloc(5 * 1024 * 1024 + 1, 'a'));
  await pick(BIG_PATH);
  await settle(1200);
  ok('file check: a file too large to read costs no use', (await used('files')) === 1, await getLocal('proTries'));
  await clickInPanel(c, '.fc-remove');
  await settle(400);

  // A broken PDF: read fails, so no free check is taken.
  const BAD_PDF = join(tmp, 'locked.pdf');
  writeFileSync(BAD_PDF, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\nstartxref\n0\n%%EOF\n');
  await pick(BAD_PDF);
  await settle(2000);
  ok('file check: a failed read costs no use', (await used('files')) === 1, await getLocal('proTries'));
  await clickInPanel(c, '.fc-remove').catch(() => {});
  await settle(400);

  // Two clean files in one pick: one use each (the "one file" copy).
  const PNG2 = join(tmp, 'shot2.png');
  writeFileSync(PNG2, png(32, 16));
  await c.evaluate(() => { window.received = []; document.getElementById('attach').value = ''; });
  await (await c.$('#attach')).uploadFile(PNG_PATH, PNG2);
  ok('file check: two files in one pick both reach the site', await waitFor(async () => {
    const r = await c.evaluate(() => window.received);
    return r.includes('screenshot.png') && r.includes('shot2.png');
  }, 15_000));
  ok('file check: and cost two uses', (await used('files')) === 3, await getLocal('proTries'));

  // Held file → Composer: the page already took the use; Composer must not take another.
  const TICKET = join(tmp, 'ticket.png');
  {
    const p = await browser.newPage();
    await p.setViewport({ width: 808, height: 400, deviceScaleFactor: 1 });
    await p.setContent('<!doctype html><meta charset=utf-8><body style="margin:0;background:#fff"><div id="card" style="font:16px Arial;color:#111;padding:24px;width:760px"><p>Refund ada.obi@example.com card 4111 1111 1111 1111.</p></div></body>');
    await (await p.$('#card')).screenshot({ path: TICKET });
    await p.close();
  }
  await pick(TICKET);
  await settle(2500);
  const heldPii = await panel(c, `const p = root.querySelector('.panel.show');
    return p && { title: p.querySelector('.fc-hd')?.textContent, buttons: [...p.querySelectorAll('button')].map((b) => b.className) };`);
  ok('file check: a flagged file is held', (heldPii?.title ?? '').includes(en('fileCheckFoundTitle')) && (heldPii?.buttons ?? []).some((b) => b.includes('fc-composer')), heldPii);
  const beforeComposer = (await used('files')) ?? 0;
  ok('file check: holding it took one use', beforeComposer === 4, await getLocal('proTries'));
  const beforeTargets = new Set(browser.targets().filter((t) => t.url().startsWith(`${EXT_ORIGIN}/composer.html`)));
  await clickInPanel(c, '.fc-composer');
  const compTarget = await browser.waitForTarget((t) => t.url().startsWith(`${EXT_ORIGIN}/composer.html`) && !beforeTargets.has(t), { timeout: 10_000 });
  const comp = await compTarget.asPage();
  await comp.waitForFunction(() => {
    const v = document.getElementById('fileView');
    return v && !v.hidden && !v.classList.contains('busy');
  }, { timeout: 30_000 });
  ok('file check → Composer: opens the held file', (await comp.$eval('#fileView .file-name', (n) => n.textContent)) === 'ticket.png');
  ok('file check → Composer: does not take a second use', (await used('files')) === beforeComposer, await getLocal('proTries'));
  await comp.close();
  await clickInPanel(c, '.fc-remove').catch(() => {});
  await settle(400);

  // One use left, two files: the first is checked and keeps its findings; the
  // second waits unchecked (must not be labelled as an unsupported type).
  await setLocal({ proTries: { files: { used: 4, last: Date.now() - 60_000 } } });
  await settle(400);
  await c.evaluate(() => { window.received = []; document.getElementById('attach').value = ''; });
  await (await c.$('#attach')).uploadFile(TICKET, PNG2);
  await settle(4000);
  const mixed = await panel(c, `const p = root.querySelector('.panel.show');
    if (!p) return null;
    return { title: p.querySelector('.fc-hd')?.textContent,
             rows: [...p.querySelectorAll('.match-row')].map((r) => ({
               name: r.querySelector('.fc-name')?.textContent,
               state: r.querySelector('.fc-state')?.textContent,
               finds: [...r.querySelectorAll('.fc-find')].map((f) => f.textContent),
             })),
             buttons: [...p.querySelectorAll('button')].map((b) => b.className) };`);
  ok('file check, partial: still held (second file unchecked)', (await c.evaluate(() => window.received)).length === 0);
  ok('file check, partial: flagged file keeps its findings',
    mixed?.rows?.some((r) => r.name === 'ticket.png' && r.finds?.some((f) => /ada\.obi@example\.com/.test(f))), mixed);
  ok('file check, partial: unpaid file says Not checked',
    mixed?.rows?.some((r) => r.name === 'shot2.png' && r.state === en('tryFileUnchecked')), mixed);
  ok('file check, partial: Clean in Composer stays available',
    (mixed?.buttons ?? []).some((b) => b.includes('fc-composer')), mixed);
  ok('file check, partial: only one more use taken', (await used('files')) === 5, await getLocal('proTries'));
  await clickInPanel(c, '.fc-remove');
  await settle(400);

  // The fifth check says it was the last.
  await setLocal({ proTries: { files: { used: 4, last: Date.now() - 60_000 } } });
  await settle(400);
  await pick(PNG_PATH);
  ok('file check: the 5th is checked and reaches the site', await waitFor(async () => (await c.evaluate(() => window.received)).includes('screenshot.png')));
  ok('file check: and says it was the last of 5', (await toasts(c)).includes(en('tryUsedLast', FILES, '5')), await toasts(c));

  // Spent: the file waits, unchecked, until the user decides.
  await pick(PNG_PATH);
  await settle(1200);
  ok('file check, spent: the site does not get the file', (await c.evaluate(() => window.received)).length === 0, await c.evaluate(() => window.received));
  const held = await panel(c, `const p = root.querySelector('.panel.show');
    return p && { title: p.querySelector('.fc-hd')?.textContent, intro: p.querySelector('.muted')?.textContent,
                  state: p.querySelector('.fc-state')?.textContent, buttons: [...p.querySelectorAll('button')].map((b) => b.className) };`);
  ok('file check, spent: the panel says it cannot check now', held?.title === `🛡 ${en('tryFileHeldTitle')}`, held);
  ok('file check, spent: and when the next check is', held?.intro?.startsWith(en('tryFileHeldIntro')) && /Next free check (today|tomorrow) at /.test(held?.intro ?? ''), held?.intro);
  ok('file check, spent: the file is marked not checked', held?.state === en('tryFileUnchecked'), held?.state);
  ok('file check, spent: Remove, Send without a check, trial', ['fc-remove', 'fc-send', 'fc-trial'].every((c) => held?.buttons?.some((b) => b.includes(c))), held?.buttons);
  ok('file check, spent: nothing taken', (await used('files')) === 5);
  await shot(c, 'tries-file-held.png');
  await clickInPanel(c, '.fc-send');
  ok('file check, spent: Send without a check delivers it', await waitFor(async () => (await c.evaluate(() => window.received)).includes('screenshot.png'), 5000));
  await c.close();
  await setLocal({ settings: { enabled: true, aliasMode: false, checkFiles: false } });

  // ── The Composer ────────────────────────────────────────────────────────────
  await setLocal({ proTries: {} });
  const d = await browser.newPage();
  watchRequests(d);
  await d.goto(`${EXT_ORIGIN}/composer.html`, { waitUntil: 'networkidle0' });
  await settle(600);
  ok('composer: Decoy shows 5 free', (await text(d, '#decoyModeBtn .pro-tag')) === en('tryTagLeft', '5'));
  ok('composer: so does the attach button', (await text(d, '#attachBtn .pro-tag')) === en('tryTagLeft', '5'));
  await d.click('#decoyModeBtn');
  await settle(300);
  ok('composer: Decoy mode switches on, no use taken', (await d.$eval('#decoyModeBtn', (n) => n.classList.contains('active'))) && (await used('decoy')) === 0);
  await d.type('#draft', 'Write to ada.obi@outlook.com');
  await settle(600);
  // A double click: one use.
  await d.evaluate(() => { const b = document.getElementById('protectBtn'); b.click(); b.click(); });
  await settle(600);
  const drafted = await d.$eval('#draft', (n) => n.value);
  ok('composer: protecting puts in a decoy', !drafted.includes('ada.obi@outlook.com') && !drafted.includes('[Email'), drafted);
  ok('composer: one use', (await used('decoy')) === 1);
  ok('composer: and says one use covers the draft', (await text(d, '#notice')) === en('tryUsedDecoy', '1', '5'), await text(d, '#notice'));
  await d.type('#draft', ' and lena.ruiz@proton.me');
  await settle(600);
  await d.click('#protectBtn');
  await settle(600);
  ok('composer: more in the same draft, same use', (await used('decoy')) === 1 && !(await d.$eval('#draft', (n) => n.value)).includes('lena.ruiz'));
  await d.click('#clearBtn');
  await settle(300);
  await d.type('#draft', 'Write to kofi.mensah@gmail.com');
  await settle(600);
  await d.click('#protectBtn');
  await settle(600);
  ok('composer: a cleared draft takes the next use', (await used('decoy')) === 2);
  await (await d.$('#fileIn')).uploadFile(PNG_PATH);
  // The view unhides before the read finishes; the use is taken only after.
  ok('composer: a file opens in the file view', await waitFor(async () =>
    (await visible(d, '#fileView')) && !(await d.$eval('#fileView', (n) => n.classList.contains('busy'))), 15_000));
  ok('composer: and takes one files use', await waitFor(async () => (await used('files')) === 1, 5_000), await getLocal('proTries'));
  ok('composer: the attach tag counts down', (await text(d, '#attachBtn .pro-tag')) === en('tryTagLeft', '4'));
  // Password/broken PDF: open fails, so no second use.
  const BAD_COMP = join(tmp, 'composer-bad.pdf');
  writeFileSync(BAD_COMP, '%PDF-1.4\nbad\n');
  await d.click('.file-back');
  await settle(300);
  await (await d.$('#fileIn')).uploadFile(BAD_COMP);
  await settle(2500);
  ok('composer: a failed PDF costs no use', (await used('files')) === 1, await getLocal('proTries'));
  await shot(d, 'tries-composer.png');
  await d.close();

  // ── The popup ───────────────────────────────────────────────────────────────
  await setLocal({ proTries: { decoy: { used: 2, last: Date.now() - 60_000 } }, settings: { enabled: true, aliasMode: false, checkFiles: false } });
  const pop = await browser.newPage();
  watchRequests(pop);
  await pop.goto(`${EXT_ORIGIN}/popup.html`, { waitUntil: 'networkidle0' });
  await settle(600);
  ok('popup: the Try Pro free meter is there', await visible(pop, '#tryMeter'));
  const rows = await pop.$$eval('#tryList .try-row', (r) => r.map((n) => [n.querySelector('.try-name').textContent, n.querySelector('.try-status').textContent, n.querySelectorAll('.dot.on').length]));
  ok('popup: decoys 3 of 5 left, three dots lit', JSON.stringify(rows[0]) === JSON.stringify([DECOYS, en('tryStatusLeft', '3', '5'), 3]), rows[0]);
  ok('popup: the others 5 of 5', rows.slice(1).every(([, s, dots]) => s === en('tryStatusLeft', '5', '5') && dots === 5), rows);
  ok('popup: the meter names all four', rows.map((r) => r[0]).join('|') === [DECOYS, WATCHLIST, RULES, FILES].join('|'));
  await shot(pop, 'tries-popup.png');
  await pop.click('#decoyModeToggle + .slider');
  await settle(300);
  ok('popup: Decoy mode switches on', (await getLocal('settings'))?.aliasMode === true);
  ok('popup: without taking a use', (await used('decoy')) === 2);
  await pop.click('#checkFilesToggle + .slider');
  await settle(300);
  ok('popup: Check images & files switches on', (await getLocal('settings'))?.checkFiles === true && (await used('files')) === 0);

  await pop.click('.tab-btn[data-tab="rules"]');
  await settle(200);
  await pop.click('#addRuleBtn');
  await settle(300);
  ok('popup: Add rule opens the editor', await pop.$eval('#addRuleOverlay', (n) => n.classList.contains('open')));
  ok('popup: opening it takes no use', (await used('rules')) === 0);
  await pop.type('#ruleNameIn', 'Ticket numbers');
  await pop.click('.type-opt[data-type="keyword"]');
  await pop.type('#keywordIn', 'TCK-0042');
  await pop.type('#ruleReplacementIn', '[ticket]');
  await settle(200);
  await pop.click('#saveRuleBtn');
  await settle(600);
  ok('popup: saving the rule takes one use', (await used('rules')) === 1);
  ok('popup: and says so', (await text(pop, '#rulesMsg')) === en('tryUsedWelcome', RULES, '1', '5'), await text(pop, '#rulesMsg'));
  ok('popup: the rule is saved', ((await getLocal('customRules')) ?? []).some((r) => r.name === 'Ticket numbers'));
  ok('popup: the editor closed', !(await pop.$eval('#addRuleOverlay', (n) => n.classList.contains('open'))));

  // Editing a saved rule is free.
  const ruleId = ((await getLocal('customRules')) ?? []).find((r) => r.name === 'Ticket numbers')?.id;
  await pop.evaluate(() => {
    let n = [...document.querySelectorAll('.rule-title-txt')].find((t) => t.textContent === 'Ticket numbers');
    while (n && !n.querySelector?.('.rule-edit')) n = n.parentElement;
    n?.querySelector('.rule-edit')?.click();
  });
  await settle(300);
  ok('popup: a saved rule opens for editing', await pop.$eval('#addRuleOverlay', (n) => n.classList.contains('open')));
  await pop.$eval('#ruleReplacementIn', (n) => { n.value = ''; });
  await pop.type('#ruleReplacementIn', '[ticket-id]');
  await settle(200);
  await pop.click('#saveRuleBtn');
  await settle(600);
  ok('popup: saving the edit takes no use', (await used('rules')) === 1, await getLocal('proTries'));
  ok('popup: the edit is saved', ((await getLocal('customRules')) ?? []).some((r) => r.id === ruleId && r.replacement === '[ticket-id]'));

  const empty = join(tmp, 'empty.csv');
  writeFileSync(empty, 'term,action\n');
  await (await pop.$('#termsFileIn')).uploadFile(empty);
  await settle(500);
  ok('popup: a watchlist with nothing in it takes no use', (await used('watchlist')) === 0);
  const csv = join(tmp, 'terms.csv');
  writeFileSync(csv, 'term,action\nProject Kestrel,mask\n');
  await (await pop.$('#termsFileIn')).uploadFile(csv);
  await settle(700);
  ok('popup: importing a watchlist takes one use', (await used('watchlist')) === 1);
  ok('popup: the terms are imported', ((await getLocal('customTerms')) ?? []).length === 1);
  ok('popup: and the note says which use', (await text(pop, '#termsMsg'))?.includes(en('tryUsedWelcome', WATCHLIST, '1', '5')), await text(pop, '#termsMsg'));
  await shot(pop, 'tries-popup-rules.png');
  await pop.close();

  ok('privacy: the worker could be watched', watchingWorker);
  ok('privacy: no request from the worker', swRequests.length === 0, swRequests);
  ok('privacy: none from the Composer or the popup', pageRequests.length === 0, pageRequests);
} catch (e) {
  fail++;
  console.log(`FAIL  crashed: ${e.stack ?? e}`);
} finally {
  await browser.close();
  site.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

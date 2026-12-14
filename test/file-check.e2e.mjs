// 0.7.0 end-to-end: files on their way into a chat site, in real Chrome with
// the unpacked extension. The fixture chat records every file it receives, by
// paste, by drop and through its own file input. With "Check images & files"
// on, a file showing personal data must not reach it until the user decides;
// a clean file must reach it untouched.
// Run: npm run test:e2e   (requires Chrome for Testing, see lifecycle.e2e.mjs)

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readdirSync, existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { build } from 'esbuild';
import { grantPro } from './pro-fixture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = process.env.EXT_PATH ? resolve(process.env.EXT_PATH) : ROOT;

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), '.cache', 'puppeteer'), 'chrome');
  if (!existsSync(root)) return null;
  for (const b of readdirSync(root).sort().reverse()) {
    for (const p of [
      join(root, b, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, b, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(root, b, 'chrome-linux64', 'chrome'),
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
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`); }
};
const settle = (ms = 500) => new Promise((r) => setTimeout(r, ms));
const SHOT_DIR = process.env.SHOT_DIR;
const shot = (page, name) => (SHOT_DIR ? page.screenshot({ path: join(SHOT_DIR, name) }).catch(() => {}) : null);
const en = JSON.parse(readFileSync(join(ROOT, '_locales/en/messages.json'), 'utf8'));
const msg = (key, ...subs) => {
  let m = en[key].message;
  for (const [name, ph] of Object.entries(en[key].placeholders ?? {})) m = m.replace(`$${name}$`, ph.content);
  subs.forEach((s, i) => { m = m.replace(`$${i + 1}`, s); });
  return m;
};

const CHAT = `<!doctype html><meta charset=utf-8><title>chat</title>
<div id="composer" contenteditable="true" style="min-height:40px;border:1px solid #ccc"></div>
<input type="file" id="attach" multiple>
<script>
window.received = [];
const log = (via, files) => { for (const f of files) window.received.push({ via, name: f.name, size: f.size }); };
document.getElementById('composer').addEventListener('paste', (e) => {
  if (e.clipboardData.getData('text/plain')) { e.preventDefault(); window.received.push({ via: 'paste-text', name: e.clipboardData.getData('text/plain') }); return; }
  if (e.clipboardData.files.length) { e.preventDefault(); log('paste', e.clipboardData.files); }
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => { e.preventDefault(); log('drop', e.dataTransfer.files); });
document.getElementById('attach').addEventListener('change', (e) => log('input', e.target.files));
</script>`;
const server = createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(CHAT);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const OFF = `http://localhost:${PORT}`;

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
const setLocal = (o) => sw.evaluate((x) => chrome.storage.local.set(x), o);
const tmp = mkdtempSync(join(tmpdir(), 'sether-check-'));

// ── Fixtures (fictional values) ─────────────────────────────────────────────
async function render(html, file, pdf = false) {
  const p = await browser.newPage();
  await p.setViewport({ width: 808, height: 400, deviceScaleFactor: 1 });
  await p.setContent(`<!doctype html><meta charset=utf-8><body style="margin:0;background:#fff"><div id="card" style="font:16px Arial;color:#111;padding:24px;width:760px">${html}</div></body>`);
  if (pdf) await p.pdf({ path: file, width: '8.5in', height: '11in' });
  else await (await p.$('#card')).screenshot({ path: file });
  await p.close();
}
const PII = '<p>Please refund the order.</p><p>My email is ada.obi@example.com and my card is 4111 1111 1111 1111.</p>';
const CLEAN = '<p>Hello team, the standup moves to ten tomorrow.</p><p>Bring the slides from last week.</p>';
const f = (name) => join(tmp, name);
await render(PII, f('ticket.png'));
await render(CLEAN, f('standup.png'));
await render(PII, f('invoice.pdf'), true);
await render(CLEAN, f('agenda.pdf'), true);
{
  // A scanned PDF: the ticket as a picture, no text layer (Sether's own writer).
  const p = await browser.newPage();
  await p.setViewport({ width: 808, height: 400, deviceScaleFactor: 1 });
  await p.setContent(`<!doctype html><body style="margin:0;background:#fff"><div id="card" style="font:16px Arial;color:#111;padding:24px;width:760px">${PII}</div></body>`);
  const jpeg = Buffer.from(await (await p.$('#card')).screenshot({ type: 'jpeg', quality: 90 }));
  await p.close();
  const out = await build({ entryPoints: [join(ROOT, 'src/files/pdf-writer.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  const { imagesToPdf } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  const w = jpeg.readUInt16BE(sof + 7);
  const h = jpeg.readUInt16BE(sof + 5);
  writeFileSync(f('scan.pdf'), imagesToPdf([{ jpeg, pixelWidth: w, pixelHeight: h, width: w * 0.75, height: h * 0.75 }]));
}
writeFileSync(f('notes.txt'), 'Call notes. Email ada.obi@example.com before Friday.\n');
writeFileSync(f('archive.zip'), Buffer.from('PK\x05\x06' + '\0'.repeat(18), 'binary'));

// ── Helpers ─────────────────────────────────────────────────────────────────
async function chat(origin = ORIGIN) {
  const p = await browser.newPage();
  await p.goto(`${origin}/chat`, { waitUntil: 'domcontentloaded' });
  await settle(1200);
  return p;
}
const received = (p) => p.evaluate(() => window.received);
/** A paste or drop of a file, the way the browser hands it to the page. */
async function hand(p, name, how) {
  const b64 = readFileSync(f(name)).toString('base64');
  const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.pdf') ? 'application/pdf' : name.endsWith('.zip') ? 'application/zip' : 'text/plain';
  await p.evaluate(async (data, fileName, mime, mode) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], fileName, { type: mime }));
    const box = document.getElementById('composer');
    box.focus();
    if (mode === 'paste') box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    else box.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, b64, name, type, how);
}
const card = (p) => p.evaluate(() => {
  const root = document.getElementById('sether-shield-host')?.shadowRoot;
  const panel = root?.querySelector('.panel.show');
  return {
    title: panel?.querySelector('.fc-hd')?.textContent ?? '',
    finds: [...(panel?.querySelectorAll('.fc-find') ?? [])].map((n) => n.textContent),
    buttons: [...(panel?.querySelectorAll('button') ?? [])].map((b) => b.className.split(' ')[0]),
    toast: root?.querySelector('.toast.show')?.textContent ?? '',
    hint: (() => { const h = root?.querySelector('.reply-hint'); return h && !h.hidden ? h.textContent : ''; })(),
  };
});
const press = (p, cls) => p.evaluate((c) => document.getElementById('sether-shield-host').shadowRoot.querySelector(`.panel.show .${c}`)?.click(), cls);
async function waitCard(p, title, timeout = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const c = await card(p);
    if (c.title.includes(title)) return c;
    await settle(150);
  }
  return card(p);
}
// The toast is drawn just after the file is handed on: poll briefly for it.
async function waitToast(p, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const { toast } = await card(p);
    if (toast) return toast;
    await settle(100);
  }
  return (await card(p)).toast;
}

async function waitReceived(p, n, timeout = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const r = await received(p);
    if (r.length >= n) return r;
    await settle(150);
  }
  return received(p);
}

try {
  await setLocal({
    siteSettings: { allowedSites: [ORIGIN], defaultsRev: 1 },
    settings: { enabled: true, aliasMode: false, checkFiles: true },
  });

  // ── 1. A clean screenshot goes through, untouched ───────────────────────
  const a = await chat();
  const t0 = Date.now();
  await hand(a, 'standup.png', 'paste');
  const cleanIn = await waitReceived(a, 1);
  ok('clean: the chat gets the screenshot after the check', cleanIn.length === 1 && cleanIn[0].name === 'standup.png' && cleanIn[0].via === 'paste', JSON.stringify(cleanIn));
  ok('clean: the same bytes, not a copy', cleanIn[0]?.size === readFileSync(f('standup.png')).length);
  console.log(`      (check took ${Date.now() - t0} ms, engine start included)`);
  ok('clean: a short note says it was checked', (await waitToast(a)) === msg('fileCheckClean', 'standup.png'));

  // ── 2. A screenshot with an email and a card is held ────────────────────
  await hand(a, 'ticket.png', 'paste');
  const held = await waitCard(a, msg('fileCheckFoundTitle'));
  ok('held: the panel says it shows personal data', held.title.includes(msg('fileCheckFoundTitle')), JSON.stringify(held));
  ok('held: it names what it found', held.finds.some((x) => x.includes('ada.obi@example.com')) && held.finds.some((x) => /4111/.test(x)), JSON.stringify(held.finds));
  ok('held: the chat has not received it', (await received(a)).length === 1);
  ok('held: the choices are Composer, send anyway, remove', JSON.stringify(held.buttons.slice(0, 3)) === JSON.stringify(['fc-composer', 'fc-send', 'fc-remove']), JSON.stringify(held.buttons));
  await shot(a, 'file-held.png');
  // Clicking elsewhere closes the panel; the pill still says a file is waiting.
  await a.mouse.click(400, 300);
  await settle(300);
  ok('held: closed, the shield button still says a file is on hold', (await card(a)).hint === msg('fileCheckHeld'));
  await a.click('#sether-shield-host >>> .pill');
  await settle(300);
  ok('held: opening the shield brings the held file back', (await card(a)).title.includes(msg('fileCheckFoundTitle')));
  await press(a, 'fc-send');
  const sent = await waitReceived(a, 2);
  ok('send anyway: the chat gets the original', sent.length === 2 && sent[1].name === 'ticket.png' && sent[1].size === readFileSync(f('ticket.png')).length, JSON.stringify(sent));

  // ── 3. Remove: the chat never gets it ───────────────────────────────────
  await hand(a, 'ticket.png', 'drop');
  await waitCard(a, msg('fileCheckFoundTitle'));
  await press(a, 'fc-remove');
  await settle(600);
  ok('remove: a dropped file that was held never arrives', (await received(a)).length === 2);
  ok('remove: a note says the chat did not get it', (await card(a)).toast === msg('fileCheckRemoved', 'ticket.png'));

  // ── 4. The site's own file input: held, then released through it ───────
  await (await a.$('#attach')).uploadFile(f('invoice.pdf'));
  const pdfHeld = await waitCard(a, msg('fileCheckFoundTitle'));
  ok('input: a PDF picked with the site\'s attach button is held', pdfHeld.finds.some((x) => x.includes('ada.obi@example.com')), JSON.stringify(pdfHeld));
  ok('input: the site\'s change handler has not fired', (await received(a)).length === 2);
  await press(a, 'fc-send');
  const viaInput = await waitReceived(a, 3);
  ok('input: sent anyway, it arrives through the site\'s own input', viaInput[2]?.via === 'input' && viaInput[2]?.name === 'invoice.pdf', JSON.stringify(viaInput));
  await (await a.$('#attach')).uploadFile(f('agenda.pdf'));
  const cleanPdf = await waitReceived(a, 4);
  ok('input: a clean PDF goes straight through', cleanPdf[3]?.name === 'agenda.pdf', JSON.stringify(cleanPdf));

  // A scanned PDF: drawn off screen and read with OCR.
  await (await a.$('#attach')).uploadFile(f('scan.pdf'));
  const scanHeld = await waitCard(a, msg('fileCheckFoundTitle'));
  ok('input: a scanned PDF is read with OCR and held', scanHeld.finds.some((x) => x.includes('ada.obi@example.com')), JSON.stringify(scanHeld));
  await press(a, 'fc-remove');
  await settle(300);
  ok('input: removed, the scan never reaches the site', (await received(a)).length === 4);

  // ── 5. Text files are checked; other kinds pass ─────────────────────────
  await hand(a, 'notes.txt', 'paste');
  const txt = await waitCard(a, msg('fileCheckFoundTitle'));
  ok('text: a .txt with an email is held', txt.finds.some((x) => x.includes('ada.obi@example.com')));
  await press(a, 'fc-remove');
  await settle(300);
  await hand(a, 'archive.zip', 'paste');
  const zipIn = await waitReceived(a, 5, 4000);
  ok('other: a kind Sether does not read goes through at once', zipIn[4]?.name === 'archive.zip', JSON.stringify(zipIn));

  // A copy from Excel or Word: text plus a picture of it. The site pastes the
  // text; Sether must not hold it (the prompt check scans the text instead).
  await a.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.setData('text/plain', 'Q3 totals\t1200');
    dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    document.getElementById('composer').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, readFileSync(f('ticket.png')).toString('base64'));
  await settle(400);
  const rich = await received(a);
  ok('text paste: a copy with text and a picture pastes its text, unheld', rich.at(-1)?.via === 'paste-text' && !(await card(a)).title, JSON.stringify(rich.at(-1)));
  await a.evaluate(() => window.received.pop());

  // ── 6. Clean it in the Composer, and the clean copy comes back ──────────
  const before = new Set(browser.targets().filter((t) => t.url().startsWith(`${EXT_ORIGIN}/composer.html`)));
  await hand(a, 'ticket.png', 'paste');
  await waitCard(a, msg('fileCheckFoundTitle'));
  await press(a, 'fc-composer');
  const target = await browser.waitForTarget((t) => t.url().startsWith(`${EXT_ORIGIN}/composer.html`) && !before.has(t), { timeout: 10_000 });
  const comp = await target.asPage();
  await comp.waitForFunction(() => {
    const v = document.getElementById('fileView');
    return v && !v.hidden && !v.classList.contains('busy') && document.querySelector('#fileView .region-row');
  }, { timeout: 30_000 });
  ok('composer: the held screenshot opens there with its covers',
     (await comp.$eval('#fileView .file-name', (n) => n.textContent)) === 'ticket.png' && (await comp.$$('#fileView .region-row')).length >= 2);
  ok('composer: the chat still has not received it', (await received(a)).length === 5);
  // What "Add to chat box" sends: the cleaned copy, back by the route the original came.
  const tabId = await sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u)?.id), `${ORIGIN}/chat`);
  const res = await comp.evaluate(async (id) => {
    const canvas = document.querySelector('#fileView .sheet canvas');
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return chrome.tabs.sendMessage(id, { action: 'composerInsertFile', name: 'ticket-clean.png', type: 'image/png', data: btoa(bin) });
  }, tabId);
  const back = await waitReceived(a, 6);
  ok('composer: the clean copy goes into the chat', res?.ok === true && back[5]?.name === 'ticket-clean.png' && back[5]?.via === 'paste', JSON.stringify(back.at(-1)));
  ok('composer: and is not held again on the way in', !(await card(a)).title);
  await comp.close();

  // ── 7. Off by default, and off-allowlist: nothing is held ───────────────
  await setLocal({ settings: { enabled: true, aliasMode: false } });
  await settle(400);
  await hand(a, 'ticket.png', 'paste');
  const direct = await waitReceived(a, 7, 4000);
  ok('setting off: files go straight to the chat, unchecked', direct[6]?.name === 'ticket.png' && !(await card(a)).title);
  await setLocal({ settings: { enabled: true, aliasMode: false, checkFiles: true } });
  const off = await chat(OFF);
  await hand(off, 'ticket.png', 'paste');
  const offIn = await waitReceived(off, 1, 4000);
  ok('off the allowlist: nothing is held', offIn.length === 1);
  await off.close();
  await a.close();
} catch (e) {
  fail++;
  console.log(`FAIL  run aborted: ${e?.stack ?? e}`);
} finally {
  await browser.close();
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? '✅' : '❌'} file-check e2e: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

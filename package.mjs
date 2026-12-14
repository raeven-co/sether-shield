// Builds the Chrome Web Store zip.
//
// The file list is DERIVED FROM manifest.json rather than hand-listed. The old
// hand-listed `zip -r out.zip manifest.json dist icons popup.html` was duplicated
// across two CI jobs and silently omitted _locales/ once default_locale landed,
// which produces a package the store rejects. Deriving the list means adding a
// manifest key can never again leave the package behind.
//
// Run: npm run package

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

const fail = (msg) => { console.error(`✖ ${msg}`); process.exitCode = 1; };

// ── Version parity ────────────────────────────────────────────────────────────
// The store version comes from the manifest, but a drifting package.json makes
// every future "what shipped?" question a guess.
if (manifest.version !== pkg.version) {
  fail(`version mismatch: manifest.json ${manifest.version} vs package.json ${pkg.version}`);
}

// ── Collect every path the manifest actually references ───────────────────────
const files = new Set(['manifest.json']);

const addIcons = (obj) => { for (const p of Object.values(obj ?? {})) files.add(p); };
addIcons(manifest.icons);
addIcons(manifest.action?.default_icon);
// Extension pages: each pulls its own script, and each is held to the
// no-remote-resources rule below.
const pages = [manifest.action?.default_popup, manifest.side_panel?.default_path].filter(Boolean);
// Pages the extension opens itself rather than through a manifest key: the
// offscreen page that reads files dropped into chats (chrome.offscreen).
if (manifest.permissions?.includes('offscreen')) pages.push('offscreen.html');
for (const p of pages) files.add(p);
if (manifest.background?.service_worker) files.add(manifest.background.service_worker);
for (const cs of manifest.content_scripts ?? []) {
  for (const js of cs.js ?? []) files.add(js);
  for (const css of cs.css ?? []) files.add(css);
}
for (const war of manifest.web_accessible_resources ?? []) {
  for (const r of war.resources ?? []) files.add(r);
}

// ── _locales: required whenever default_locale is set ─────────────────────────
if (manifest.default_locale) {
  if (!existsSync('_locales')) {
    fail('manifest sets default_locale but _locales/ does not exist');
  } else {
    const langs = readdirSync('_locales').filter((d) => statSync(join('_locales', d)).isDirectory());
    if (!langs.includes(manifest.default_locale)) {
      fail(`default_locale "${manifest.default_locale}" has no _locales/${manifest.default_locale}/`);
    }
    for (const l of langs) files.add(join('_locales', l, 'messages.json'));
  }
}

// Pages pull their scripts with a relative src; make sure those came along.
for (const page of pages) {
  if (!existsSync(page)) continue;
  const html = readFileSync(page, 'utf8');
  for (const m of html.matchAll(/(?:src|href)="([^"#:]+)"/g)) {
    const ref = m[1].replace(/^\.\//, '');
    if (!ref.startsWith('http') && existsSync(ref)) files.add(ref);
  }
  // "Zero network calls" covers extension pages too: no remote fonts, styles
  // or scripts (remote scripts are also banned outright in MV3).
  for (const m of html.matchAll(/<(?:link|script)\b[^>]*\b(?:href|src)="(?:https?:)?\/\/[^"]*"/gi)) {
    fail(`${page} loads a remote resource: ${m[0]}`);
  }
}

// ── Files pages load at runtime ───────────────────────────────────────────────
// The OCR worker and the engines it and the PDF reader load by URL
// (chrome.runtime.getURL), all shipped inside the package: nothing is fetched
// from a CDN. vendor/ is rebuilt from node_modules by build.mjs.
if (pages.includes('offscreen.html') || pages.includes('composer.html')) {
  files.add('dist/ocr-worker.js');
  if (!existsSync('vendor')) fail('vendor/ is missing (run npm run build)');
  else {
    for (const f of readdirSync('vendor', { recursive: true })) {
      const path = join('vendor', String(f));
      if (statSync(path).isFile()) files.add(path);
    }
  }
}

// ── Everything referenced must exist ──────────────────────────────────────────
for (const f of files) {
  if (!existsSync(f)) fail(`manifest references "${f}" but it is not on disk (did you run npm run build?)`);
}

// ── Nothing sensitive or dead-weight may ship ─────────────────────────────────
for (const f of files) {
  if (/^(src|test|node_modules|store-assets)\//.test(f) || f.endsWith('.map') || f.endsWith('.ts')) {
    fail(`refusing to package "${f}" — source/test artifacts must not ship`);
  }
}

// ── Network: Free never calls out; Pro activation is the one request ─────────
// Prompt text, files and mappings never leave the device. The only request the
// extension can make is Sether Pro's activation/renewal from the background
// worker, to sether.ai. The OCR worker fetches only its model from inside the
// package (chrome.runtime.getURL). Everything else must have no network call.
if (process.env.SETHER_TEST_KEYS || process.env.SETHER_TEST_ISSUER) {
  fail('SETHER_TEST_KEYS / SETHER_TEST_ISSUER are set: this build trusts a test licence key. Rebuild without them.');
}
const NETWORK = /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource/g;
for (const f of [...files].filter((f) => f.startsWith('dist/') && f.endsWith('.js'))) {
  const code = readFileSync(f, 'utf8');
  const calls = code.match(NETWORK) ?? [];
  if (f === manifest.background?.service_worker) {
    if (calls.length !== 1 || calls[0] !== 'fetch(' || !code.includes('https://sether.ai/api/tool-access/activate')) {
      fail(`${f}: expected exactly one fetch, to sether.ai's activation endpoint; found ${JSON.stringify(calls)}`);
    }
    if ((code.match(/BEGIN PUBLIC KEY/g) ?? []).length !== 1) fail(`${f}: must carry exactly one licence key, the pinned one`);
    if (/127\.0\.0\.1|localhost/.test(code)) fail(`${f}: refers to a local test issuer`);
  } else if (f === 'dist/ocr-worker.js') {
    if (calls.length !== 1 || !code.includes('eng.traineddata.gz')) fail(`${f}: may fetch only its packaged model`);
  } else if (calls.length) {
    fail(`${f}: network-capable call ${JSON.stringify(calls)} in a bundle that must stay offline`);
  }
}
if (!/connect-src 'self' https:\/\/sether\.ai;/.test(manifest.content_security_policy?.extension_pages ?? '')) {
  fail("CSP connect-src must be exactly 'self' https://sether.ai");
}

if (process.exitCode) {
  console.error('\nPackaging aborted.');
  process.exit(1);
}

// ── Zip ───────────────────────────────────────────────────────────────────────
const out = join('out', `sether-shield-v${manifest.version}.zip`);
mkdirSync('out', { recursive: true });
rmSync(out, { force: true });

// -X strips extra file attributes for a more reproducible archive.
execFileSync('zip', ['-q', '-X', '-r', out, ...[...files].sort()], { stdio: 'inherit' });

const size = statSync(out).size;
console.log(`\n📦 ${out}  (${(size / 1024).toFixed(0)} KB)`);
for (const f of [...files].sort()) console.log(`   ${f}`);

// Loud about what was intentionally left behind, so "did the icons ship?" is
// never a mystery.
const unreferenced = existsSync('icons')
  ? readdirSync('icons').map((f) => join('icons', f)).filter((f) => !files.has(f))
  : [];
if (unreferenced.length) {
  console.log(`\n   excluded (not referenced by manifest): ${unreferenced.join(', ')}`);
}

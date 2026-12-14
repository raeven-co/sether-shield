import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Regenerate src/locales.ts from _locales/ before bundling. Throws on key drift.
execFileSync(process.execPath, ['gen-locales.mjs'], { stdio: 'inherit' });

// ── Vendored engines ──────────────────────────────────────────────────────────
// Reading images and PDFs runs on the user's device, in workers, from files
// that ship inside the extension: nothing is fetched from a CDN (the default
// for both libraries) and nothing leaves the machine. Copied as published,
// never rebundled, with their licences beside them.
const NM = 'node_modules';
const VENDOR = 'vendor';
const files = [
  // Tesseract OCR (Apache-2.0). The .wasm.js build carries the WASM inside,
  // the SIMD + LSTM-only variant is the one every Chrome that has side panels runs.
  ['tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'tesseract/tesseract-core-simd-lstm.wasm.js'],
  ['tesseract.js-core/LICENSE', 'tesseract/LICENSE'],
  // English model, tessdata_best integer build (Apache-2.0, tesseract-ocr/tessdata_best).
  ['@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', 'tesseract/eng.traineddata.gz'],
  // PDF.js (Apache-2.0): the library, its worker, the decoders scanned PDFs
  // need (JBIG2, JPEG 2000, colour profiles) and the CJK character maps.
  ['pdfjs-dist/build/pdf.min.mjs', 'pdfjs/pdf.min.mjs'],
  ['pdfjs-dist/build/pdf.worker.min.mjs', 'pdfjs/pdf.worker.min.mjs'],
  ['pdfjs-dist/LICENSE', 'pdfjs/LICENSE'],
  ['pdfjs-dist/wasm/jbig2.wasm', 'pdfjs/wasm/jbig2.wasm'],
  ['pdfjs-dist/wasm/openjpeg.wasm', 'pdfjs/wasm/openjpeg.wasm'],
  ['pdfjs-dist/wasm/qcms_bg.wasm', 'pdfjs/wasm/qcms_bg.wasm'],
  ['pdfjs-dist/wasm/LICENSE_JBIG2', 'pdfjs/wasm/LICENSE_JBIG2'],
  ['pdfjs-dist/wasm/LICENSE_OPENJPEG', 'pdfjs/wasm/LICENSE_OPENJPEG'],
  ['pdfjs-dist/wasm/LICENSE_QCMS', 'pdfjs/wasm/LICENSE_QCMS'],
  ['pdfjs-dist/wasm/LICENSE_PDFJS_JBIG2', 'pdfjs/wasm/LICENSE_PDFJS_JBIG2'],
  ['pdfjs-dist/wasm/LICENSE_PDFJS_OPENJPEG', 'pdfjs/wasm/LICENSE_PDFJS_OPENJPEG'],
  ['pdfjs-dist/wasm/LICENSE_PDFJS_QCMS', 'pdfjs/wasm/LICENSE_PDFJS_QCMS'],
  ['pdfjs-dist/cmaps', 'pdfjs/cmaps'],
  ['pdfjs-dist/iccs', 'pdfjs/iccs'],
];
rmSync(VENDOR, { recursive: true, force: true });
for (const [from, to] of files) {
  const src = join(NM, from);
  if (!existsSync(src)) throw new Error(`build: ${src} is missing (run npm ci)`);
  const dest = join(VENDOR, to);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
}
writeFileSync(
  join(VENDOR, 'NOTICE'),
  [
    'Third-party files shipped with Sether Shield, unmodified:',
    '- tesseract/: Tesseract OCR via tesseract.js-core (Apache-2.0, see tesseract/LICENSE)',
    '  and the English model from tesseract-ocr/tessdata_best (Apache-2.0).',
    '- pdfjs/: PDF.js by Mozilla (Apache-2.0, see pdfjs/LICENSE); decoders under pdfjs/wasm',
    '  carry their own licences; character maps from Adobe (BSD-3-Clause, via PDF.js).',
    '',
  ].join('\n'),
);
const vendored = readdirSync(VENDOR, { recursive: true }).length;

// Sether Pro checks passes against the key pinned in src/pro.ts. Tests build
// with a throwaway key and a local issuer instead (SETHER_TEST_KEYS = JSON
// {keyId: pem}, SETHER_TEST_ISSUER = origin); package.mjs refuses such a build.
const testKeys = process.env.SETHER_TEST_KEYS;
const testIssuer = process.env.SETHER_TEST_ISSUER;
if (testKeys) JSON.parse(testKeys);
const common = {
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome110',
  logLevel: 'info',
  legalComments: 'none',
  define: {
    __SETHER_TEST_KEYS__: testKeys || 'undefined',
    __SETHER_TEST_ISSUER__: testIssuer ? JSON.stringify(testIssuer) : 'undefined',
  },
};

const entries = [
  { entryPoints: ['src/content.ts'], outfile: 'dist/content.js' },
  { entryPoints: ['src/popup.ts'], outfile: 'dist/popup.js' },
  { entryPoints: ['src/composer.ts'], outfile: 'dist/composer.js' },
  { entryPoints: ['src/background.ts'], outfile: 'dist/background.js' },
  { entryPoints: ['src/offscreen.ts'], outfile: 'dist/offscreen.js' },
  // A classic worker: the Tesseract core loads with importScripts().
  { entryPoints: ['src/files/ocr-worker.ts'], outfile: 'dist/ocr-worker.js' },
];

const watch = process.argv.includes('--watch');

for (const e of entries) {
  const opts = { ...common, ...e };
  if (watch) {
    const ctx = await esbuild.context(opts);
    await ctx.watch();
    console.log(`watching ${e.entryPoints[0]}`);
  } else {
    await esbuild.build(opts);
  }
}
console.log(`vendor/: ${vendored} entries copied`);
if (testKeys || testIssuer) console.log('TEST BUILD: trusts a test licence key/issuer. Never package this.');

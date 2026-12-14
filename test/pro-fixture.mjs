// Sether Pro in tests. Test builds (node test/build-test.mjs) also trust a
// throwaway key kept in test/.cache (gitignored); production builds trust only
// the key pinned in src/pro.ts, and package.mjs refuses a test build.

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY_FILE = join(ROOT, 'test', '.cache', 'pro-test-key.json');

/** Local issuer the activation suite serves. */
export const TEST_ISSUER = 'http://127.0.0.1:8787';
/** An activation code of the real shape (built from parts, it is not a secret). */
export const TEST_CODE = 'sth_' + '5e'.repeat(32);

export function testKey() {
  if (existsSync(KEY_FILE)) return JSON.parse(readFileSync(KEY_FILE, 'utf8'));
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const key = {
    keyId: createHash('sha256').update(der).digest('hex').slice(0, 16),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
  mkdirSync(dirname(KEY_FILE), { recursive: true });
  writeFileSync(KEY_FILE, JSON.stringify(key));
  return key;
}

export function testBuildEnv() {
  const { keyId, publicPem } = testKey();
  return { SETHER_TEST_KEYS: JSON.stringify({ [keyId]: publicPem }), SETHER_TEST_ISSUER: TEST_ISSUER };
}

/** A pass signed with the test key, shaped like sether.ai's. */
export function makePass({ plan = 'pro', passDays = 6, endsDays = 30, iss = 'https://sether.ai', product = 'shield' } = {}) {
  const { keyId, privatePem } = testKey();
  const now = Math.floor(Date.now() / 1000);
  const ends = now + endsDays * 86400;
  const claims = {
    v: 1, iss, aud: 'sether-tools', sub: 'test-account', product, plan,
    features: ['decoy', 'watchlist', 'rules', 'reply_restore', 'composer_decoy', 'files'],
    iat: now, exp: Math.min(now + passDays * 86400, ends),
    trial_ends_at: plan === 'trial' ? ends : null, paid_until: plan === 'pro' ? ends : null,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return { payload, signature: sign('sha256', Buffer.from(payload), privatePem).toString('base64url'), keyId };
}

/** Give the extension behind this service worker a Pro pass. */
export async function grantPro(sw, opts) {
  const stored = { code: TEST_CODE, ...makePass(opts), lastTry: Date.now() };
  await sw.evaluate((o) => chrome.storage.local.set({ pro: o }), stored);
}

export async function dropPro(sw) {
  await sw.evaluate(() => chrome.storage.local.remove('pro'));
}

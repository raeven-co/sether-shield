// Sether Pro pass checks (0.7.0): signature, claims, renewal policy, request.
// Run: node test/pro.test.mjs

import { build } from 'esbuild';
import { generateKeyPairSync, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const out = await build({
  stdin: { contents: `export * from './src/pro.ts'; export * from './src/pro-shared.ts';`, resolveDir: path.join(dir, '..'), loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const pro = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

let failed = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ok  ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}\n       got      ${a}\n       expected ${e}`);
  }
}
async function rejects(name, promise, reason) {
  try {
    await promise;
    check(name, 'accepted', `rejected (${reason})`);
  } catch (e) {
    check(name, e.message, reason);
  }
}

// A throwaway key, signing the way sether.ai does (RS256 over the base64url payload).
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyId = await pro.keyIdOf(pem);
const keys = { [keyId]: pem };
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const now = Date.parse('2026-12-14T10:00:00Z');
const sec = (ms) => Math.floor(ms / 1000);
function claims(over = {}) {
  return {
    v: 1, iss: 'https://sether.ai', aud: 'sether-tools', sub: 'acct-1', product: 'shield', plan: 'pro',
    features: ['decoy'], iat: sec(now), exp: sec(now) + 5 * 86400, trial_ends_at: null, paid_until: sec(now) + 30 * 86400,
    ...over,
  };
}
function pass(c = claims(), key = privateKey, id = keyId) {
  const payload = b64url(JSON.stringify(c));
  return { payload, signature: b64url(sign('sha256', Buffer.from(payload), key)), keyId: id };
}
const opts = { now, keys, issuers: ['https://sether.ai'] };

console.log('pinned key');
const pinned = Object.keys(pro.TRUSTED_KEYS);
check('only the production key is trusted by default', pinned, ['d42f4653d9f0012d']);
check('its id matches its contents', await pro.keyIdOf(pro.TRUSTED_KEYS.d42f4653d9f0012d), 'd42f4653d9f0012d');
check('default issuer is sether.ai', pro.ACTIVATE_URL, 'https://sether.ai/api/tool-access/activate');

console.log('verifyPass');
check('a genuine pass verifies', (await pro.verifyPass(pass(), opts)).plan, 'pro');
const tampered = pass();
tampered.payload = b64url(JSON.stringify(claims({ plan: 'pro', paid_until: sec(now) + 999 * 86400 })));
await rejects('an edited payload', pro.verifyPass(tampered, opts), 'bad_signature');
await rejects('signed by another key', pro.verifyPass(pass(claims(), other.privateKey), opts), 'bad_signature');
await rejects('an unknown key id', pro.verifyPass(pass(claims(), privateKey, 'ffffffffffffffff'), opts), 'unknown_key');
await rejects('a key filed under the wrong id', pro.verifyPass(pass(), { ...opts, keys: { [keyId]: other.publicKey.export({ type: 'spki', format: 'pem' }) } }), 'unknown_key');
await rejects('an expired pass', pro.verifyPass(pass(claims({ exp: sec(now) - 1 })), opts), 'expired');
await rejects('another audience', pro.verifyPass(pass(claims({ aud: 'other' })), opts), 'bad_audience');
await rejects('the VS Code product', pro.verifyPass(pass(claims({ product: 'vscode' })), opts), 'bad_product');
await rejects('another issuer', pro.verifyPass(pass(claims({ iss: 'https://evil.example' })), opts), 'bad_issuer');
await rejects('another version', pro.verifyPass(pass(claims({ v: 2 })), opts), 'bad_version');
await rejects('a damaged signature', pro.verifyPass({ ...pass(), signature: 'not base64url!' }, opts), 'bad_encoding');
await rejects('a production build trusts no test key', pro.verifyPass(pass()), 'unknown_key');
check('a free-plan pass still verifies (it just unlocks nothing)', (await pro.verifyPass(pass(claims({ plan: 'free' })), opts)).plan, 'free');

console.log('viewOf');
const code = 'sth_' + 'ab'.repeat(32);
check('nothing stored = Free', pro.viewOf(null, null), pro.FREE_VIEW);
const proClaims = await pro.verifyPass(pass(), opts);
check('pro', pro.viewOf({ code }, proClaims), { active: true, plan: 'pro', endsAt: (sec(now) + 30 * 86400) * 1000, passEndsAt: (sec(now) + 5 * 86400) * 1000, hasCode: true });
const trialClaims = await pro.verifyPass(pass(claims({ plan: 'trial', trial_ends_at: sec(now) + 3 * 86400, paid_until: null })), opts);
check('trial shows the trial end', pro.viewOf({ code }, trialClaims).endsAt, (sec(now) + 3 * 86400) * 1000);
const freeClaims = await pro.verifyPass(pass(claims({ plan: 'free' })), opts);
check('free-plan pass is not active', pro.viewOf({ code, lastError: 'not_pro' }, freeClaims), { active: false, plan: 'free', endsAt: null, passEndsAt: null, hasCode: true, error: 'not_pro' });
check('code without a valid pass', pro.viewOf({ code, lastError: 'network' }, null), { active: false, plan: 'free', endsAt: null, passEndsAt: null, hasCode: true, error: 'network' });

console.log('shouldRenew');
const day = 86_400_000;
const nearEnd = { ...proClaims, exp: sec(now + day) };
check('no code: never', pro.shouldRenew(null, null, now), false);
check('plenty of time left: no', pro.shouldRenew({ code, lastTry: 0 }, proClaims, now), false);
check('under two days left: yes', pro.shouldRenew({ code, lastTry: now - 13 * 3_600_000 }, nearEnd, now), true);
check('tried within 12 h: no', pro.shouldRenew({ code, lastTry: now - 3_600_000 }, nearEnd, now), false);
check('expired after a network failure: retry', pro.shouldRenew({ code, lastTry: now - 13 * 3_600_000, lastError: 'network' }, null, now), true);
check('refused code: wait for the user', pro.shouldRenew({ code, lastTry: 0, lastError: 'invalid' }, null, now), false);
check('no trial or Pro: wait for the user', pro.shouldRenew({ code, lastTry: 0, lastError: 'not_pro' }, freeClaims, now), false);

console.log('isActivationCode');
check('a real code', pro.isActivationCode(code), true);
check('too short', pro.isActivationCode('sth_abc'), false);
check('upper case', pro.isActivationCode('sth_' + 'AB'.repeat(32)), false);
check('another prefix', pro.isActivationCode('sk_' + 'ab'.repeat(32)), false);

console.log('requestPass');
let seen;
const reply = (status, body) => async (url, init) => {
  seen = { url, init };
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
};
const good = { entitlement: { payload: 'p', signature: 's', key_id: 'k' }, public_key: 'x', server_time: 'y' };
check('200 gives the pass', await pro.requestPass(code, reply(200, good)), { ok: true, pass: { payload: 'p', signature: 's', keyId: 'k' } });
check('sends only the code and the product', {
  url: seen.url, method: seen.init.method, auth: seen.init.headers.Authorization, body: seen.init.body,
  credentials: seen.init.credentials, redirect: seen.init.redirect, referrer: seen.init.referrerPolicy,
}, {
  url: 'https://sether.ai/api/tool-access/activate', method: 'POST', auth: `Bearer ${code}`, body: '{"product":"shield"}',
  credentials: 'omit', redirect: 'error', referrer: 'no-referrer',
});
check('401 = code refused', await pro.requestPass(code, reply(401, { error: 'invalid_credential' })), { ok: false, error: 'invalid' });
check('503 = try later', await pro.requestPass(code, reply(503, { error: 'tools_update_pending' })), { ok: false, error: 'network' });
check('429 = try later', await pro.requestPass(code, reply(429, {})), { ok: false, error: 'network' });
check('422 = failed', await pro.requestPass(code, reply(422, {})), { ok: false, error: 'failed' });
check('not JSON = failed', await pro.requestPass(code, reply(200, '<html>')), { ok: false, error: 'failed' });
check('missing fields = failed', await pro.requestPass(code, reply(200, { entitlement: { payload: 'p' } })), { ok: false, error: 'failed' });
check('offline = network', await pro.requestPass(code, async () => { throw new TypeError('Failed to fetch'); }), { ok: false, error: 'network' });

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log('\nall pro checks passed');

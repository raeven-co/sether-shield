// Sether Pro for Shield: checking a Pro pass. Background worker only.
//
// Free never contacts Sether. With Pro, the background worker trades the
// user's activation code (made on sether.ai/account) for a signed pass, valid
// for up to 7 days and never past the trial or paid period. This module checks
// that pass against the public key pinned below, so a pass cannot be forged
// by editing storage or by whoever answers the request. Pure: no chrome.* and
// no network of its own (requestPass is handed the fetch to use).

import { PRO_ISSUER, type ProError, type ProPlan, type ProView } from './pro-shared.js';

/** sether.ai's licence signing key (RS256), by key id = first 16 hex of the
 *  SHA-256 of its DER. A key rotation on the server needs a Shield release. */
const PINNED_KEYS: Readonly<Record<string, string>> = {
  d42f4653d9f0012d: `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEArn4+ff1Eo2CCLWR9RafT
FtL5pamc0QQHKW3aksFOfdoVz+f3Lz9UjN+LlU/xdpB6egP/HSlwGAHgz4aro1wc
NyumYfmfi5ZEOm0M0l8jiYxlADQY2El40oba+ZOc4HcVcDZgqKXyLRCRN4sB0WLr
MnoLQp8f3pMAW5ZEz4U76og6Yi0APa7tfl/0TRxRL81mpcTQlXoVMOjsNZywLBNw
4JKm9au42YSI+4mYQ9Mo80xqQWczPbfI9PB7NNaLNYlyWgm2pF8KG96/Gd+HLLWV
5jFGkPVYcTRaAgT0Gs3d5MgPYepXVSaJiQPCR/+AimG4lgCHHXoNlsUfIw3ZzoYr
gA1KzMh5TQUcarXHl+nxNJyafxQIYOsvq67cYyOtn0gHBB5WD1Jza0U+twO3EYAs
GDFGRLlr7pxuN9OhVwm8U2qlsewBQZ143tBi6qCCZxZhd7OrEEh5YIsLfHpZeI4v
rPZHepMfEo7bG/G5UhENYcRwZsC0dGkbDQCYj2HIf3x/AgMBAAE=
-----END PUBLIC KEY-----`,
};

// Test builds only (SETHER_TEST_KEYS / SETHER_TEST_ISSUER at build time, see
// build.mjs). package.mjs refuses to package a build made with either.
declare const __SETHER_TEST_KEYS__: Record<string, string> | undefined;
declare const __SETHER_TEST_ISSUER__: string | undefined;

const TEST_KEYS = typeof __SETHER_TEST_KEYS__ === 'object' && __SETHER_TEST_KEYS__ ? __SETHER_TEST_KEYS__ : {};
const TEST_ISSUER = typeof __SETHER_TEST_ISSUER__ === 'string' ? __SETHER_TEST_ISSUER__ : '';

/** Where passes come from, and the issuers and keys a pass may carry. */
export const ISSUER = TEST_ISSUER || PRO_ISSUER;
// Written out in full so the packaged bundle names the one endpoint it calls
// (package.mjs checks for it).
export const ACTIVATE_URL = TEST_ISSUER
  ? `${TEST_ISSUER}/api/tool-access/activate`
  : 'https://sether.ai/api/tool-access/activate';
export const TRUSTED_ISSUERS: readonly string[] = TEST_ISSUER ? [PRO_ISSUER, TEST_ISSUER] : [PRO_ISSUER];
export const TRUSTED_KEYS: Readonly<Record<string, string>> = { ...TEST_KEYS, ...PINNED_KEYS };

/** Renew when the pass has less than this left. */
export const RENEW_BEFORE_MS = 2 * 86_400_000;
/** At most one automatic renewal attempt per this long. */
export const RETRY_AFTER_MS = 12 * 3_600_000;

/** What the background worker keeps in chrome.storage.local. */
export interface StoredPro {
  code: string;
  payload?: string;
  signature?: string;
  keyId?: string;
  /** Last activation or renewal attempt (ms). */
  lastTry?: number;
  lastError?: ProError;
}

export interface Pass {
  payload: string;
  signature: string;
  keyId: string;
}

export interface PassClaims {
  v: number;
  iss: string;
  aud: string;
  sub: string;
  product: string;
  plan: string;
  features: unknown[];
  iat: number;
  exp: number;
  trial_ends_at?: number | null;
  paid_until?: number | null;
}

const CODE = /^sth_[a-f0-9]{64}$/;

/** The shape sether.ai hands out on the account page. */
export function isActivationCode(code: string): boolean {
  return CODE.test(code);
}

function bytesOfBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesOfBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('bad_encoding');
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  return bytesOfBase64(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
}

function derOfPem(pem: string): Uint8Array<ArrayBuffer> {
  return bytesOfBase64(pem.replace(/-----[^-]+-----|\s+/g, ''));
}

/** Key id as sether.ai computes it: first 16 hex of SHA-256(DER). */
export async function keyIdOf(pem: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', derOfPem(pem)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

export function decodeClaims(payload: string): PassClaims {
  const claims: unknown = JSON.parse(new TextDecoder().decode(bytesOfBase64Url(payload)));
  if (!claims || typeof claims !== 'object') throw new Error('bad_claims');
  return claims as PassClaims;
}

export interface VerifyOptions {
  now?: number;
  keys?: Readonly<Record<string, string>>;
  issuers?: readonly string[];
}

/** The claims of a genuine, unexpired Shield pass. Throws otherwise. */
export async function verifyPass(pass: Pass, opts: VerifyOptions = {}): Promise<PassClaims> {
  const keys = opts.keys ?? TRUSTED_KEYS;
  const issuers = opts.issuers ?? TRUSTED_ISSUERS;
  const pem = Object.prototype.hasOwnProperty.call(keys, pass.keyId) ? keys[pass.keyId] : undefined;
  if (!pem || (await keyIdOf(pem)) !== pass.keyId) throw new Error('unknown_key');
  const key = await crypto.subtle.importKey('spki', derOfPem(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const genuine = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    bytesOfBase64Url(pass.signature),
    new TextEncoder().encode(pass.payload),
  );
  if (!genuine) throw new Error('bad_signature');
  const claims = decodeClaims(pass.payload);
  if (claims.v !== 1) throw new Error('bad_version');
  if (claims.aud !== 'sether-tools') throw new Error('bad_audience');
  if (!issuers.includes(claims.iss)) throw new Error('bad_issuer');
  if (claims.product !== 'shield') throw new Error('bad_product');
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= (opts.now ?? Date.now())) throw new Error('expired');
  return claims;
}

function planOf(claims: PassClaims | null): ProPlan {
  return claims?.plan === 'trial' || claims?.plan === 'pro' ? claims.plan : 'free';
}

function secondsToMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value * 1000 : null;
}

/** What Shield shows and allows, from what is stored and the verified claims
 *  (null when there is no pass or it failed verification). */
export function viewOf(stored: StoredPro | null, claims: PassClaims | null): ProView {
  const plan = planOf(claims);
  const active = claims !== null && plan !== 'free';
  const view: ProView = {
    active,
    plan,
    endsAt: active ? secondsToMs(plan === 'pro' ? claims.paid_until : claims.trial_ends_at) : null,
    passEndsAt: active ? secondsToMs(claims.exp) : null,
    hasCode: !!stored?.code,
  };
  if (stored?.lastError) view.error = stored.lastError;
  return view;
}

/** Whether to try renewing now, without being asked. Never for a code the
 *  server refused or an account with no trial or Pro: those wait for the user
 *  to press "Check again", so Shield does not keep calling for nothing. */
export function shouldRenew(stored: StoredPro | null, claims: PassClaims | null, now = Date.now()): boolean {
  if (!stored?.code) return false;
  if (stored.lastError === 'invalid' || stored.lastError === 'not_pro') return false;
  if (claims && claims.exp * 1000 - now > RENEW_BEFORE_MS) return false;
  return now - (stored.lastTry ?? 0) >= RETRY_AFTER_MS;
}

export type PassResult = { ok: true; pass: Pass } | { ok: false; error: ProError };

/** Trade an activation code for a pass. Sends the code and the product name,
 *  nothing else. Never throws. */
export async function requestPass(code: string, send: typeof fetch, url = ACTIVATE_URL): Promise<PassResult> {
  let res: Response;
  try {
    res = await send(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${code}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ product: 'shield' }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, error: 'network' };
  }
  if (res.status === 401) return { ok: false, error: 'invalid' };
  if (res.status === 429 || res.status >= 500) return { ok: false, error: 'network' };
  if (!res.ok) return { ok: false, error: 'failed' };
  try {
    const body = (await res.json()) as { entitlement?: { payload?: unknown; signature?: unknown; key_id?: unknown } };
    const e = body.entitlement;
    if (typeof e?.payload !== 'string' || typeof e.signature !== 'string' || typeof e.key_id !== 'string') {
      return { ok: false, error: 'failed' };
    }
    return { ok: true, pass: { payload: e.payload, signature: e.signature, keyId: e.key_id } };
  } catch {
    return { ok: false, error: 'failed' };
  }
}

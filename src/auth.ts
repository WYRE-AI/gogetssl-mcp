/**
 * GoGetSSL login. POST /api/auth with the reseller username and API password
 * returns a session `key` (valid 365 days per the vendor docs) that every
 * other call sends as the `auth_key` query parameter.
 *
 * Keys are cached in memory only, keyed by a SHA-256 of the credentials (the
 * password itself is never a map key), for AUTH_KEY_TTL_MS, far below the
 * vendor's 365 days. This cache is the only state shared across requests; an
 * entry can only be reached by presenting the same username and password.
 */
import { createHash } from 'node:crypto';
import { CredentialError, GoGetSslApiError, type GoGetSslCredentials } from './types.js';
import { send } from './upstream.js';

export const AUTH_KEY_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_CACHED_KEYS = 1000;
const MAX_CREDENTIAL_LENGTH = 256;

/** Trims both values and rejects empty, oversized, or control-character input. No message ever includes a credential. */
export function validateCredentials(creds: GoGetSslCredentials): GoGetSslCredentials {
  const username = creds.username.trim();
  const apiPassword = creds.apiPassword.trim();
  if (!username || !apiPassword) throw new CredentialError('Both the GoGetSSL username and the API password are required.');
  for (const value of [username, apiPassword]) {
    // eslint-disable-next-line no-control-regex
    if (value.length > MAX_CREDENTIAL_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new CredentialError('The GoGetSSL username or API password is too long or contains control characters.');
    }
  }
  return { username, apiPassword };
}

interface CacheEntry {
  promise: Promise<string>;
  /** Set once the login resolves; read by redaction. */
  key?: string;
  expires: number;
}

const cache = new Map<string, CacheEntry>();

function cacheId(creds: GoGetSslCredentials): string {
  return createHash('sha256').update(creds.username.trim()).update('\0').update(creds.apiPassword.trim()).digest('hex');
}

async function login(creds: GoGetSslCredentials): Promise<string> {
  let body: unknown;
  try {
    body = await send({ method: 'POST', path: '/auth', form: { user: creds.username, pass: creds.apiPassword } });
  } catch (err) {
    if (err instanceof GoGetSslApiError) throw new GoGetSslApiError(`GoGetSSL login failed. ${err.message}`, err.status, err.requestId);
    throw err;
  }
  const key = body && typeof body === 'object' ? (body as { key?: unknown }).key : undefined;
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(key)) throw new GoGetSslApiError('GoGetSSL login returned no auth key.');
  return key;
}

/** The cached auth key for these credentials, logging in first if there is none (concurrent callers share one login). */
export function authKeyFor(creds: GoGetSslCredentials): Promise<string> {
  const id = cacheId(creds);
  const hit = cache.get(id);
  if (hit && hit.expires > Date.now()) return hit.promise;
  cache.delete(id);
  if (cache.size >= MAX_CACHED_KEYS) cache.delete(cache.keys().next().value as string);

  const entry: CacheEntry = { promise: login(creds), expires: Date.now() + AUTH_KEY_TTL_MS };
  entry.promise.then(
    (key) => {
      entry.key = key;
    },
    () => {
      if (cache.get(id) === entry) cache.delete(id);
    },
  );
  cache.set(id, entry);
  return entry.promise;
}

/** Drops the cached key after the vendor rejected it, unless another request already replaced it. */
export function forgetAuthKey(creds: GoGetSslCredentials, rejectedKey: string): void {
  const id = cacheId(creds);
  if (cache.get(id)?.key === rejectedKey) cache.delete(id);
}

/** The resolved auth key cached for these credentials, if any. Used only to redact it from output and logs. */
export function knownAuthKey(creds: GoGetSslCredentials): string | undefined {
  return cache.get(cacheId(creds))?.key;
}

/** Test-only. */
export function resetAuthKeyCache(): void {
  cache.clear();
}

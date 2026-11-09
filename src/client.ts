/**
 * Credential scope and the authenticated call. Gateway mode puts each
 * request's credentials in an AsyncLocalStorage scope; stdio and
 * AUTH_MODE=env read them from the environment. Gateway mode never reads env.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { authKeyFor, forgetAuthKey, knownAuthKey, validateCredentials } from './auth.js';
import { API_PASSWORD_ENV, isGatewayMode, USERNAME_ENV } from './config.js';
import { CredentialError, GoGetSslApiError, type GoGetSslCredentials } from './types.js';
import { send, type UpstreamRequest } from './upstream.js';

export { runWithAbortSignal } from './upstream.js';

const credentialStore = new AsyncLocalStorage<GoGetSslCredentials>();

/** Runs fn with per-request credentials (gateway mode: from the X-GoGetSSL-* headers). */
export function runWithCredentials<T>(creds: GoGetSslCredentials, fn: () => T): T {
  return credentialStore.run(creds, fn);
}

function envCredentials(): GoGetSslCredentials | undefined {
  const username = process.env[USERNAME_ENV]?.trim();
  const apiPassword = process.env[API_PASSWORD_ENV]?.trim();
  return username && apiPassword ? { username, apiPassword } : undefined;
}

/** Per-request credentials if in scope; otherwise env, except in gateway mode, which never reads env. */
export function resolveCredentials(): GoGetSslCredentials {
  const scoped = credentialStore.getStore();
  if (scoped) return scoped;
  if (isGatewayMode()) {
    throw new CredentialError('No GoGetSSL credentials on this request. Gateway mode requires the X-GoGetSSL-Username and X-GoGetSSL-Api-Password headers.');
  }
  const env = envCredentials();
  if (!env) throw new CredentialError(`No GoGetSSL credentials configured. Set ${USERNAME_ENV} and ${API_PASSWORD_ENV}.`);
  return env;
}

/** Every secret that must never appear in output or logs: the API passwords and auth keys in scope and in env. */
export function knownSecrets(): string[] {
  const scoped = credentialStore.getStore();
  const env = envCredentials();
  return [scoped?.apiPassword.trim(), process.env[API_PASSWORD_ENV]?.trim(), scoped && knownAuthKey(scoped), env && knownAuthKey(env)].filter(
    (s): s is string => !!s,
  );
}

/**
 * Calls GoGetSSL with these credentials. Authenticated calls send the cached
 * auth key as `auth_key` (logging in first if needed); if the vendor rejects
 * the key, the call logs in again and retries exactly once.
 */
export async function gogetsslCall(creds: GoGetSslCredentials, req: UpstreamRequest, authenticated = true): Promise<unknown> {
  const login = validateCredentials(creds);
  if (!authenticated) return send(req);
  const withKey = (key: string): UpstreamRequest => ({ ...req, query: { auth_key: key, ...req.query } });

  const key = await authKeyFor(login);
  try {
    return await send(withKey(key));
  } catch (err) {
    if (!(err instanceof GoGetSslApiError && err.authKeyRejected)) throw err;
    forgetAuthKey(login, key);
    return send(withKey(await authKeyFor(login)));
  }
}

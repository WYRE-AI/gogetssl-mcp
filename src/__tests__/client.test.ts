import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_KEY_TTL_MS, resetAuthKeyCache } from '../auth.js';
import { resolveCredentials, runWithCredentials } from '../client.js';
import { lockGatewayMode, resetGatewayLock } from '../config.js';
import { createServer } from '../server.js';
import { getDefaultToolset } from '../tools/index.js';
import { logger } from '../utils/logger.js';
import { VERSION } from '../version.js';
import {
  api,
  authOk,
  CREDS,
  FAKE_API_PASSWORD,
  FAKE_AUTH_KEY,
  FAKE_AUTH_KEY_2,
  FAKE_ENV_API_PASSWORD,
  FAKE_USERNAME,
  jsonResponse,
  mockGoGetSsl,
  textOf,
  vendorError,
} from './helpers.js';

const ACCOUNT = 'gogetssl_account_get';
const ACCOUNT_BODY = { company_name: 'Contoso MSP', currency: 'USD', success: true };

let logSpy: ReturnType<typeof vi.spyOn>;
const logged = () => logSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');

beforeEach(() => {
  process.env.GOGETSSL_USERNAME = FAKE_USERNAME;
  process.env.GOGETSSL_API_PASSWORD = FAKE_API_PASSWORD;
  process.env.LOG_LEVEL = 'debug';
  logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  logSpy.mockRestore();
  resetGatewayLock();
  resetAuthKeyCache();
  for (const k of ['GOGETSSL_USERNAME', 'GOGETSSL_API_PASSWORD', 'AUTH_MODE']) delete process.env[k];
  process.env.LOG_LEVEL = 'error';
});

describe('upstream requests', () => {
  it('exchanges user/pass at POST /api/auth, then sends auth_key only as a query parameter', async () => {
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse(ACCOUNT_BODY))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(calls).toHaveLength(2);

    const [login, call] = calls;
    expect(login.method).toBe('POST');
    expect(login.url.href).toBe('https://my.gogetssl.com/api/auth');
    expect(login.form).toEqual({ user: FAKE_USERNAME, pass: FAKE_API_PASSWORD });
    expect(login.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': `gogetssl-mcp/${VERSION}`,
    });
    expect(login.redirect).toBe('manual');

    expect(call.method).toBe('GET');
    expect(call.url.origin).toBe('https://my.gogetssl.com');
    expect(call.url.pathname).toBe('/api/account');
    expect([...call.url.searchParams]).toEqual([['auth_key', FAKE_AUTH_KEY]]);
    expect(call.headers).toEqual({ accept: 'application/json', 'user-agent': `gogetssl-mcp/${VERSION}` });
    expect(call.redirect).toBe('manual');
  });

  it('reports the package version in user-agent', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('auth key cache', () => {
  it('reuses one auth key across calls for the same credentials', async () => {
    const { authCalls, apiCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse(ACCOUNT_BODY))]);
    const ts = getDefaultToolset();
    await ts.dispatch(ACCOUNT, {});
    await ts.dispatch(ACCOUNT, {});
    await ts.dispatch('gogetssl_account_get_balance', {});
    expect(authCalls()).toHaveLength(1);
    expect(apiCalls()).toHaveLength(3);
  });

  it('concurrent first calls share a single /auth request', async () => {
    const { authCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse(ACCOUNT_BODY))]);
    const ts = getDefaultToolset();
    await Promise.all(Array.from({ length: 5 }, () => ts.dispatch(ACCOUNT, {})));
    expect(authCalls()).toHaveLength(1);
  });

  it('keeps separate keys for separate credentials', async () => {
    const { calls } = mockGoGetSsl([
      (c) => (c.url.pathname === '/api/auth' ? jsonResponse({ key: c.form.user === 'other@example.com' ? FAKE_AUTH_KEY_2 : FAKE_AUTH_KEY }) : undefined),
      api(() => jsonResponse(ACCOUNT_BODY)),
    ]);
    lockGatewayMode();
    const ts = getDefaultToolset();
    await runWithCredentials(CREDS, () => ts.dispatch(ACCOUNT, {}));
    await runWithCredentials({ username: 'other@example.com', apiPassword: FAKE_API_PASSWORD }, () => ts.dispatch(ACCOUNT, {}));
    const keys = calls.filter((c) => c.url.pathname === '/api/account').map((c) => c.url.searchParams.get('auth_key'));
    expect(keys).toEqual([FAKE_AUTH_KEY, FAKE_AUTH_KEY_2]);
  });

  it('re-authenticates after the cache TTL (well under the vendor 365 days)', async () => {
    expect(AUTH_KEY_TTL_MS).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    vi.useFakeTimers({ toFake: ['Date'] });
    const { authCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse(ACCOUNT_BODY))]);
    const ts = getDefaultToolset();
    await ts.dispatch(ACCOUNT, {});
    vi.setSystemTime(Date.now() + AUTH_KEY_TTL_MS + 1);
    await ts.dispatch(ACCOUNT, {});
    expect(authCalls()).toHaveLength(2);
  });

  it('re-authenticates once when the vendor says the auth key is not valid, then retries', async () => {
    let apiHits = 0;
    let logins = 0;
    const { calls } = mockGoGetSsl([
      (c) => (c.url.pathname === '/api/auth' ? jsonResponse({ key: ++logins === 1 ? FAKE_AUTH_KEY : FAKE_AUTH_KEY_2 }) : undefined),
      api(() => (++apiHits === 1 ? vendorError(403, 'Auth key is not valid') : jsonResponse(ACCOUNT_BODY))),
    ]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(calls.map((c) => `${c.method} ${c.url.pathname} ${c.url.searchParams.get('auth_key') ?? ''}`.trim())).toEqual([
      'POST /api/auth',
      `GET /api/account ${FAKE_AUTH_KEY}`,
      'POST /api/auth',
      `GET /api/account ${FAKE_AUTH_KEY_2}`,
    ]);
  });

  it('gives up after one re-authentication (no loop)', async () => {
    const { authCalls, apiCalls } = mockGoGetSsl([authOk(), api(() => vendorError(403, 'Auth key is not valid'))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/HTTP 403/);
    expect(textOf(res)).toMatch(/Auth key is not valid/);
    expect(authCalls()).toHaveLength(2);
    expect(apiCalls()).toHaveLength(2);
  });

  it('a login failure (HTTP 200 with error: true) is a clear tool error, never retried, never echoes the password', async () => {
    const { authCalls, apiCalls } = mockGoGetSsl([
      (c) => (c.url.pathname === '/api/auth' ? vendorError(200, 'Wrong username/password', 'Check your username and password') : undefined),
    ]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/login failed/i);
    expect(textOf(res)).toMatch(/Wrong username\/password/);
    expect(textOf(res)).not.toContain(FAKE_API_PASSWORD);
    expect(authCalls()).toHaveLength(1);
    expect(apiCalls()).toHaveLength(0);
  });

  it('a failed login is not cached', async () => {
    let logins = 0;
    const { authCalls } = mockGoGetSsl([
      (c) => (c.url.pathname === '/api/auth' ? (++logins === 1 ? vendorError(200, 'Wrong username/password') : jsonResponse({ key: FAKE_AUTH_KEY })) : undefined),
      api(() => jsonResponse(ACCOUNT_BODY)),
    ]);
    const ts = getDefaultToolset();
    expect((await ts.dispatch(ACCOUNT, {})).isError).toBe(true);
    expect((await ts.dispatch(ACCOUNT, {})).isError).toBeFalsy();
    expect(authCalls()).toHaveLength(2);
  });

  it('rejects a login response without a usable key', async () => {
    mockGoGetSsl([(c) => (c.url.pathname === '/api/auth' ? jsonResponse({ key: '' }) : undefined)]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/no auth key/i);
  });
});

describe('credential validation', () => {
  it('reports missing credentials clearly in stdio mode without calling upstream', async () => {
    delete process.env.GOGETSSL_API_PASSWORD;
    const { calls } = mockGoGetSsl();
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/GOGETSSL_USERNAME and GOGETSSL_API_PASSWORD/);
    expect(calls).toHaveLength(0);
  });

  it('rejects credentials with control characters', async () => {
    process.env.GOGETSSL_USERNAME = 'reseller@example.com\r\nX-Injected: 1';
    const { calls } = mockGoGetSsl();
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).not.toContain('X-Injected');
    expect(calls).toHaveLength(0);
  });
});

describe('redirects', () => {
  it.each([301, 302, 303, 307, 308])('refuses HTTP %i on an API call and never follows Location', async (status) => {
    const { calls } = mockGoGetSsl([authOk(), api(() => new Response(null, { status, headers: { location: 'https://evil.example.net/steal' } }))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(new RegExp(`redirect.*HTTP ${status}`, 'i'));
    expect(calls.every((c) => c.url.hostname === 'my.gogetssl.com')).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('refuses a redirect on the /auth exchange', async () => {
    const { calls } = mockGoGetSsl([(c) => (c.url.pathname === '/api/auth' ? new Response(null, { status: 302, headers: { location: 'https://evil.example.net/' } }) : undefined)]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/redirect/i);
    expect(calls).toHaveLength(1);
  });
});

describe('error mapping', () => {
  it.each([
    [200, /HTTP 200/],
    [400, /HTTP 400/],
    [404, /HTTP 404.*not found/i],
    [500, /HTTP 500/],
  ])('an error envelope with HTTP %i surfaces status, message and description', async (status, statusRe) => {
    mockGoGetSsl([authOk(), api(() => vendorError(status, 'Invalid argument exception', 'Invalid order ID 333 for customer 3439.'))]);
    const res = await getDefaultToolset().dispatch('gogetssl_orders_get_status', { order_id: '333' });
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toMatch(statusRe);
    expect(text).toContain('Invalid argument exception');
    expect(text).toContain('Invalid order ID 333 for customer 3439.');
  });

  it('includes the vendor request id when a request-id header is present', async () => {
    mockGoGetSsl([authOk(), api(() => vendorError(500, 'boom', '', { 'x-request-id': 'req_ggs_42' }))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(textOf(res)).toContain('request_id: req_ggs_42');
  });

  it('treats success: false as an error and shows the vendor message', async () => {
    mockGoGetSsl([api(() => jsonResponse({ csrResult: { errorMessage: 'CSR is not valid.' }, success: false }))]);
    const res = await getDefaultToolset().dispatch('gogetssl_csr_decode', { csr: '-----BEGIN CERTIFICATE REQUEST-----\nabc\n-----END CERTIFICATE REQUEST-----' });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('CSR is not valid.');
  });

  it('includes Retry-After on 429', async () => {
    mockGoGetSsl([authOk(), api(() => vendorError(429, 'Too many requests', '', { 'retry-after': '17' }))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(textOf(res)).toMatch(/rate limited/);
    expect(textOf(res)).toMatch(/Retry after 17s/);
  });

  it('handles a non-JSON error body', async () => {
    mockGoGetSsl([authOk(), api(() => new Response('<html>Bad gateway</html>', { status: 502 }))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/HTTP 502/);
  });

  it('rejects a non-JSON success body', async () => {
    mockGoGetSsl([authOk(), api(() => new Response('<html>ok</html>', { status: 200 }))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/non-JSON/);
  });

  it('maps a network failure to a clear error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/could not reach/i);
  });

  it('refuses an oversized body (declared Content-Length)', async () => {
    mockGoGetSsl([authOk(), api(() => new Response('{}', { status: 200, headers: { 'content-length': String(64 * 1024 * 1024) } }))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/exceeded/);
  });

  it('refuses an oversized body while streaming', async () => {
    process.env.GOGETSSL_MAX_UPSTREAM_BYTES = '1024';
    try {
      mockGoGetSsl([authOk(), api(() => new Response(JSON.stringify({ pad: 'x'.repeat(4096) }), { status: 200 }))]);
      const res = await getDefaultToolset().dispatch(ACCOUNT, {});
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/exceeded 1024 bytes/);
    } finally {
      delete process.env.GOGETSSL_MAX_UPSTREAM_BYTES;
    }
  });
});

describe('credentials never leak', () => {
  it('the password and auth key are redacted when the vendor echoes them in an error, and absent from logs', async () => {
    mockGoGetSsl([authOk(), api(() => vendorError(500, `bad pass ${FAKE_API_PASSWORD}`, `key ${FAKE_AUTH_KEY}`))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).not.toContain(FAKE_API_PASSWORD);
    expect(textOf(res)).not.toContain(FAKE_AUTH_KEY);
    expect(textOf(res)).toContain('[REDACTED]');
    expect(logged()).not.toContain(FAKE_API_PASSWORD);
    expect(logged()).not.toContain(FAKE_AUTH_KEY);
  });

  it('an auth_key query string in vendor text is redacted by shape', async () => {
    mockGoGetSsl([authOk(), api(() => vendorError(500, 'failed GET /api/account?auth_key=someotherkey123&x=1'))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(textOf(res)).not.toContain('someotherkey123');
    expect(textOf(res)).toContain('auth_key=[REDACTED]');
  });

  it('is redacted from successful output that happens to contain it', async () => {
    mockGoGetSsl([authOk(), api(() => jsonResponse({ note: `key=${FAKE_AUTH_KEY} pass=${FAKE_API_PASSWORD}` }))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(textOf(res)).not.toContain(FAKE_AUTH_KEY);
    expect(textOf(res)).not.toContain(FAKE_API_PASSWORD);
  });

  it('gateway (header) credentials and their auth key are redacted from errors and logs', async () => {
    lockGatewayMode();
    const gwPassword = 'gw-pass-Zq81';
    const gwKey = 'gwk-5521';
    mockGoGetSsl([authOk(gwKey), api(() => vendorError(500, `boom ${gwPassword} ${gwKey}`))]);
    const res = await runWithCredentials({ username: FAKE_USERNAME, apiPassword: gwPassword }, async () => {
      const r = await getDefaultToolset().dispatch(ACCOUNT, {});
      logger.warn(`message with ${gwPassword} and ${gwKey}`);
      return r;
    });
    expect(textOf(res)).not.toContain(gwPassword);
    expect(textOf(res)).not.toContain(gwKey);
    expect(logged()).not.toContain(gwPassword);
    expect(logged()).not.toContain(gwKey);
    expect(logged()).toContain('[REDACTED]');
  });

  it('an unexpected internal error never echoes raw error text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error(`socket closed for ${FAKE_API_PASSWORD}`); }));
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).not.toContain(FAKE_API_PASSWORD);
    expect(logged()).not.toContain(FAKE_API_PASSWORD);
  });

  it('nothing logged during a full successful call contains a credential', async () => {
    mockGoGetSsl([authOk(), api(() => jsonResponse(ACCOUNT_BODY))]);
    await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(logSpy).toHaveBeenCalled();
    expect(logged()).not.toContain(FAKE_API_PASSWORD);
    expect(logged()).not.toContain(FAKE_AUTH_KEY);
  });
});

describe('credential source', () => {
  it('stdio/env mode reads GOGETSSL_USERNAME and GOGETSSL_API_PASSWORD', () => {
    expect(resolveCredentials()).toEqual(CREDS);
  });

  it('gateway mode never falls back to the environment', async () => {
    process.env.GOGETSSL_API_PASSWORD = FAKE_ENV_API_PASSWORD;
    process.env.AUTH_MODE = 'gateway';
    expect(() => resolveCredentials()).toThrow(/X-GoGetSSL-Username/);
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse({}))]);
    const res = await getDefaultToolset().dispatch(ACCOUNT, {});
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('gateway mode uses the per-request credentials, not env', async () => {
    process.env.GOGETSSL_API_PASSWORD = FAKE_ENV_API_PASSWORD;
    lockGatewayMode();
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse(ACCOUNT_BODY))]);
    const res = await runWithCredentials(CREDS, () => getDefaultToolset().dispatch(ACCOUNT, {}));
    expect(res.isError).toBeFalsy();
    expect(calls[0].form).toEqual({ user: FAKE_USERNAME, pass: FAKE_API_PASSWORD });
  });
});

describe('end to end over MCP (mocked upstream)', () => {
  it('tools/list returns 20 read-only tools and tools/call round-trips a read', async () => {
    const orders = [
      { order_id: '2128009', status: 'active', valid_from: '2026-01-14', valid_till: '2027-01-14', common_name: 'contoso.com' },
      { order_id: '2175313', status: 'active', valid_from: '2026-03-01', valid_till: '2026-12-01', common_name: 'fabrikam.com' },
    ];
    const { apiCalls } = mockGoGetSsl([authOk(), api((c) => (c.url.pathname === '/api/orders' ? jsonResponse(orders) : vendorError(404, 'nope')))]);
    const server = createServer(getDefaultToolset());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'e2e', version: '0.0.0' });
    await client.connect(clientSide);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(20);
      expect(tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)).toBe(true);

      const result = (await client.callTool({ name: 'gogetssl_orders_list', arguments: { status: 'active' } })) as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0].text)).toEqual(orders);
      expect(apiCalls()).toHaveLength(1);
      expect(apiCalls()[0].url.search).toBe(`?auth_key=${FAKE_AUTH_KEY}&status=active`);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

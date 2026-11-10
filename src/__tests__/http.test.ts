import { createHmac } from 'node:crypto';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAuthKeyCache } from '../auth.js';
import { resolveCredentials } from '../client.js';
import { isGatewayMode, resetGatewayLock } from '../config.js';
import { resolveHttpConfig, s2sSecretProblem, startHttpServer, StartupError, type HttpConfig } from '../http.js';
import { resetToolsets } from '../tools/index.js';
import { FAKE_API_PASSWORD, FAKE_AUTH_KEY, FAKE_ENV_API_PASSWORD, FAKE_S2S_SECRET, FAKE_USERNAME, jsonResponse } from './helpers.js';

const ENV_KEYS = [
  'AUTH_MODE',
  'CONDUIT_S2S_SECRET',
  'MCP_ALLOW_INSECURE_DEV',
  'MCP_HTTP_HOST',
  'MCP_HTTP_PORT',
  'MCP_ALLOWED_HOSTS',
  'GOGETSSL_USERNAME',
  'GOGETSSL_API_PASSWORD',
  'GOGETSSL_TOOL_TIERS',
];
const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const servers: Server[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(async () => {
  vi.unstubAllGlobals();
  resetGatewayLock();
  resetToolsets();
  resetAuthKeyCache();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});
afterAll(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function mint(secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`t=${t}`).digest('hex')}`;
}

async function listen(overrides: Partial<HttpConfig> = {}): Promise<number> {
  const config: HttpConfig = { s2sSecret: FAKE_S2S_SECRET, host: '127.0.0.1', port: 0, authMode: 'gateway', allowedHosts: null, ...overrides };
  const server = await startHttpServer(config);
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

const listTools = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const callAccount = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gogetssl_account_get', arguments: {} } });

const gatewayHeaders = { 'x-gogetssl-username': FAKE_USERNAME, 'x-gogetssl-api-password': FAKE_API_PASSWORD };

function post(port: number, body: string, headers: Record<string, string> = {}, path = '/mcp') {
  return realFetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body,
  });
}

/** Loopback traffic goes to the real fetch (the server under test); GoGetSSL traffic is recorded and mocked. */
function stubGoGetSslOnly() {
  const upstream: Array<{ path: string; user?: string; pass?: string; authKey?: string | null }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === '127.0.0.1') return realFetch(input, init);
      if (url.pathname === '/api/auth') {
        const form = new URLSearchParams(String(init?.body ?? ''));
        upstream.push({ path: url.pathname, user: form.get('user') ?? undefined, pass: form.get('pass') ?? undefined });
        return jsonResponse({ key: FAKE_AUTH_KEY });
      }
      upstream.push({ path: url.pathname, authKey: url.searchParams.get('auth_key') });
      return jsonResponse({ company_name: 'Contoso MSP', success: true });
    }),
  );
  return upstream;
}

type RpcResult = { result: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } };

describe('resolveHttpConfig (startup fails closed)', () => {
  it('refuses an empty S2S secret (the container default)', () => {
    // Mirrors the Dockerfile ENV with no CONDUIT_S2S_SECRET supplied.
    expect(() =>
      resolveHttpConfig({ MCP_TRANSPORT: 'http', MCP_HTTP_PORT: '8080', MCP_HTTP_HOST: '0.0.0.0', AUTH_MODE: 'gateway', GOGETSSL_TOOL_TIERS: 'read' }),
    ).toThrow(/CONDUIT_S2S_SECRET is empty/);
  });

  it.each([
    ['changeme', /placeholder/],
    ['replace-with-a-real-secret-0123456789abcdef', /placeholder/],
    ['unknown', /shorter than 32/],
    ['short-but-random-Xy7', /shorter than 32/],
    ['a'.repeat(64), /repeated/],
    ['abcd'.repeat(10), /repeated/],
  ])('refuses weak secret %j', (secret, why) => {
    expect(s2sSecretProblem(secret)).toMatch(why);
    expect(() => resolveHttpConfig({ CONDUIT_S2S_SECRET: secret, AUTH_MODE: 'gateway' })).toThrow(StartupError);
  });

  it('accepts a strong secret and defaults to 127.0.0.1:8080', () => {
    expect(resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'gateway' })).toMatchObject({
      host: '127.0.0.1',
      port: 8080,
      authMode: 'gateway',
      allowedHosts: null,
    });
  });

  it('insecure dev mode always binds loopback and still refuses a placeholder', () => {
    expect(resolveHttpConfig({ MCP_ALLOW_INSECURE_DEV: '1', MCP_HTTP_HOST: '0.0.0.0', AUTH_MODE: 'gateway' })).toMatchObject({ host: '127.0.0.1', s2sSecret: '' });
    expect(() => resolveHttpConfig({ MCP_ALLOW_INSECURE_DEV: '1', CONDUIT_S2S_SECRET: 'changeme' })).toThrow(StartupError);
  });

  it('env mode requires both GOGETSSL_USERNAME and GOGETSSL_API_PASSWORD', () => {
    const base = { CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'env' };
    expect(() => resolveHttpConfig(base)).toThrow(/GOGETSSL_USERNAME and GOGETSSL_API_PASSWORD/);
    expect(() => resolveHttpConfig({ ...base, GOGETSSL_USERNAME: FAKE_USERNAME })).toThrow(/GOGETSSL_API_PASSWORD/);
    expect(() => resolveHttpConfig({ ...base, GOGETSSL_USERNAME: FAKE_USERNAME, GOGETSSL_API_PASSWORD: FAKE_API_PASSWORD })).not.toThrow();
  });

  it('a startup error never echoes the password', () => {
    try {
      resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'env', GOGETSSL_USERNAME: FAKE_USERNAME, GOGETSSL_API_PASSWORD: `${FAKE_API_PASSWORD}\u0007` });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain(FAKE_API_PASSWORD);
    }
  });

  it('rejects unknown AUTH_MODE', () => {
    expect(() => resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'gatway' })).toThrow(/AUTH_MODE/);
  });

  it.each([' gateway', 'GATEWAY', '\tGateway\n'])('padded/cased AUTH_MODE %j is gateway at startup and per request', (raw) => {
    expect(resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: raw }).authMode).toBe('gateway');
    process.env.AUTH_MODE = raw;
    process.env.GOGETSSL_USERNAME = FAKE_USERNAME;
    process.env.GOGETSSL_API_PASSWORD = FAKE_ENV_API_PASSWORD;
    expect(isGatewayMode()).toBe(true);
    expect(() => resolveCredentials()).toThrow(/X-GoGetSSL-Username/);
  });

  it('an unparseable AUTH_MODE at request time fails closed (treated as gateway)', () => {
    process.env.AUTH_MODE = 'gatway';
    process.env.GOGETSSL_USERNAME = FAKE_USERNAME;
    process.env.GOGETSSL_API_PASSWORD = FAKE_ENV_API_PASSWORD;
    expect(() => resolveCredentials()).toThrow(/X-GoGetSSL-Username/);
  });
});

describe('HTTP transport', () => {
  it('/health is open and reveals no credentials', async () => {
    process.env.GOGETSSL_API_PASSWORD = FAKE_ENV_API_PASSWORD;
    const port = await listen();
    const res = await realFetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ status: 'ok', mode: 'gateway' });
    expect(body).not.toContain(FAKE_ENV_API_PASSWORD);
  });

  it('rejects /mcp without a valid S2S header', async () => {
    const port = await listen();
    expect((await post(port, listTools, gatewayHeaders)).status).toBe(401);
    expect((await post(port, listTools, { ...gatewayHeaders, 'x-gateway-s2s': mint('wrong-secret-wrong-secret-wrong-secret') })).status).toBe(401);
    expect((await post(port, listTools, { ...gatewayHeaders, 'x-gateway-s2s': mint(FAKE_S2S_SECRET, Math.floor(Date.now() / 1000) - 3600) })).status).toBe(401);
  });

  it('enforces MCP_ALLOWED_HOSTS', async () => {
    const port = await listen({ allowedHosts: new Set(['gogetssl-mcp.internal']) });
    expect((await post(port, listTools, { ...gatewayHeaders, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) })).status).toBe(403);
  });

  it('rejects bodies over 1 MiB with 413', async () => {
    const port = await listen();
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(1024 * 1024) } });
    // The server answers 413 and drops the socket; the client may see the 413 or an EPIPE/reset mid-upload.
    const outcome = await post(port, big, { ...gatewayHeaders, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) }).then(
      (res) => res.status,
      (err: Error & { cause?: { code?: string } }) => err.cause?.code,
    );
    expect([413, 'EPIPE', 'ECONNRESET']).toContain(outcome);
  });

  it.each(['//h:99999/', '//[::1/mcp', 'http://%zz/'])('answers 400 (and keeps serving) for the unparseable request target %j', async (target) => {
    const port = await listen();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: target, headers: { 'x-gateway-s2s': mint(FAKE_S2S_SECRET) } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end('{}');
    });
    expect(status).toBe(400);
    expect((await realFetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
  });

  it('rejects non-POST methods', async () => {
    const port = await listen();
    const res = await realFetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET', headers: { 'x-gateway-s2s': mint(FAKE_S2S_SECRET) } });
    expect(res.status).toBe(405);
  });

  it.each([
    ['both headers missing', {}],
    ['password header missing', { 'x-gogetssl-username': FAKE_USERNAME }],
    ['username header missing', { 'x-gogetssl-api-password': FAKE_API_PASSWORD }],
    ['blank password header', { 'x-gogetssl-username': FAKE_USERNAME, 'x-gogetssl-api-password': '  ' }],
  ])('gateway mode answers 401 when %s, even with env credentials set', async (_label, headers) => {
    process.env.GOGETSSL_USERNAME = FAKE_USERNAME;
    process.env.GOGETSSL_API_PASSWORD = FAKE_ENV_API_PASSWORD;
    const upstream = stubGoGetSslOnly();
    const port = await listen();
    const res = await post(port, callAccount, { ...headers, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) });
    expect(res.status).toBe(401);
    expect(await res.text()).toMatch(/X-GoGetSSL-Username and X-GoGetSSL-Api-Password/);
    expect(upstream).toEqual([]);
  });

  it('gateway mode sends the header credentials upstream and ignores env', async () => {
    process.env.AUTH_MODE = 'gateway';
    process.env.GOGETSSL_USERNAME = 'env-user@example.com';
    process.env.GOGETSSL_API_PASSWORD = FAKE_ENV_API_PASSWORD;
    const upstream = stubGoGetSslOnly();
    const port = await listen();
    const headers = { ...gatewayHeaders, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) };

    const list = (await (await post(port, listTools, headers)).json()) as RpcResult;
    expect(list.result.tools).toHaveLength(20);

    const call = (await (await post(port, callAccount, headers)).json()) as RpcResult;
    expect(call.result.isError).toBeFalsy();
    expect(call.result.content?.[0].text).toContain('Contoso MSP');
    expect(upstream).toEqual([
      { path: '/api/auth', user: FAKE_USERNAME, pass: FAKE_API_PASSWORD },
      { path: '/api/account', authKey: FAKE_AUTH_KEY },
    ]);
  });

  it('concurrent calls with different tenant credentials each authenticate as their own tenant', async () => {
    const tenants = Array.from({ length: 12 }, (_, i) => ({ user: `tenant${i}@example.com`, pass: `${FAKE_API_PASSWORD}-${i}`, company: `Tenant ${i}` }));
    const companyByKey = new Map(tenants.map((t) => [`key-for-${t.user}`, t.company]));
    const logins: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.hostname === '127.0.0.1') return realFetch(input, init);
        // Random delay so requests interleave and any shared-credential bug shows up as a mismatch.
        await new Promise((r) => setTimeout(r, Math.random() * 25));
        if (url.pathname === '/api/auth') {
          const form = new URLSearchParams(String(init?.body ?? ''));
          const tenant = tenants.find((t) => t.user === form.get('user') && t.pass === form.get('pass'));
          logins.push(form.get('user') ?? '');
          return tenant ? jsonResponse({ key: `key-for-${tenant.user}` }) : jsonResponse({ error: true, message: 'Wrong username/password' });
        }
        return jsonResponse({ company_name: companyByKey.get(url.searchParams.get('auth_key') ?? '') ?? 'UNKNOWN' });
      }),
    );
    const port = await listen();

    const results = await Promise.all(
      tenants.map(async (t) => {
        const res = await post(port, callAccount, { 'x-gogetssl-username': t.user, 'x-gogetssl-api-password': t.pass, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) });
        return (await res.json()) as RpcResult;
      }),
    );

    results.forEach((r, i) => {
      expect(r.result.isError, r.result.content?.[0].text).toBeFalsy();
      expect(JSON.parse(r.result.content![0].text).company_name).toBe(tenants[i].company);
    });
    expect([...logins].sort()).toEqual(tenants.map((t) => t.user).sort());
  });

  it('starting in gateway mode locks the process out of env credentials', async () => {
    await listen();
    process.env.GOGETSSL_USERNAME = FAKE_USERNAME;
    process.env.GOGETSSL_API_PASSWORD = FAKE_ENV_API_PASSWORD;
    expect(() => resolveCredentials()).toThrow(/X-GoGetSSL-Username/);
  });

  describe('X-Conduit-Tool-Tiers (reduce-only)', () => {
    async function listWith(port: number, extra: Record<string, string>): Promise<string[]> {
      const res = await post(port, listTools, { ...gatewayHeaders, 'x-gateway-s2s': mint(FAKE_S2S_SECRET), ...extra });
      expect(res.status).toBe(200);
      return ((await res.json()) as RpcResult).result.tools!.map((t) => t.name);
    }

    it('absent header or "read" exposes all 20 read tools', async () => {
      const port = await listen();
      expect(await listWith(port, {})).toHaveLength(20);
      expect(await listWith(port, { 'x-conduit-tool-tiers': 'read' })).toHaveLength(20);
      expect(await listWith(port, { 'x-conduit-tool-tiers': 'READ, write, admin' })).toHaveLength(20);
    });

    it('an empty or non-read header exposes zero tools and blocks calls', async () => {
      const upstream = stubGoGetSslOnly();
      const port = await listen();
      expect(await listWith(port, { 'x-conduit-tool-tiers': '' })).toEqual([]);
      expect(await listWith(port, { 'x-conduit-tool-tiers': 'write,admin' })).toEqual([]);
      const res = (await (await post(port, callAccount, { ...gatewayHeaders, 'x-gateway-s2s': mint(FAKE_S2S_SECRET), 'x-conduit-tool-tiers': '' })).json()) as RpcResult;
      expect(res.result.isError).toBe(true);
      expect(res.result.content?.[0].text).toBe('Error: Unknown tool: gogetssl_account_get');
      expect(upstream).toEqual([]);
    });
  });
});

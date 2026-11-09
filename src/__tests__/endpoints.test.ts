import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAuthKeyCache } from '../auth.js';
import { buildUrl } from '../upstream.js';
import { getDefaultToolset } from '../tools/index.js';
import { api, authOk, FAKE_API_PASSWORD, FAKE_AUTH_KEY, FAKE_USERNAME, jsonResponse, mockGoGetSsl, textOf } from './helpers.js';

/**
 * One row per researched endpoint (GoGetSSL API v1, Postman collection
 * 5593375/T1LHFp7m): the tool, the arguments a model sends, and the exact
 * upstream request. `query` excludes auth_key, which is checked separately.
 */
type Row = {
  tool: string;
  args: Record<string, unknown>;
  method: 'GET' | 'POST';
  path: string;
  query?: Array<[string, string]>;
  form?: Record<string, string>;
  auth?: false;
};

const ROWS: Row[] = [
  { tool: 'gogetssl_account_get', args: {}, method: 'GET', path: '/api/account' },
  { tool: 'gogetssl_account_get_balance', args: {}, method: 'GET', path: '/api/account/balance' },
  { tool: 'gogetssl_account_get_total_orders', args: {}, method: 'GET', path: '/api/account/total_orders' },
  { tool: 'gogetssl_orders_list', args: { status: 'expired' }, method: 'GET', path: '/api/orders', query: [['status', 'expired']] },
  { tool: 'gogetssl_orders_list_ssl', args: { limit: 50, offset: 100 }, method: 'GET', path: '/api/orders/ssl/all', query: [['limit', '50'], ['offset', '100']] },
  { tool: 'gogetssl_orders_get_status', args: { order_id: '1263034' }, method: 'GET', path: '/api/orders/status/1263034' },
  { tool: 'gogetssl_orders_get_statuses', args: { cids: ['1487912', '1467964'] }, method: 'POST', path: '/api/orders/statuses', form: { cids: '1487912,1467964' } },
  { tool: 'gogetssl_orders_list_unpaid', args: {}, method: 'GET', path: '/api/orders/list/unpaid' },
  { tool: 'gogetssl_orders_get_invoice', args: { order_id: '2043076' }, method: 'GET', path: '/api/orders/invoice/2043076' },
  { tool: 'gogetssl_invoices_list', args: {}, method: 'GET', path: '/api/account/invoices' },
  { tool: 'gogetssl_invoices_list_unpaid', args: {}, method: 'GET', path: '/api/account/invoices/unpaid' },
  {
    tool: 'gogetssl_invoices_list_by_period',
    args: { date_from: '2026-01-01', date_till: '2026-01-31' },
    method: 'GET',
    path: '/api/invoice',
    query: [['date_from', '2026-01-01'], ['date_till', '2026-01-31']],
  },
  { tool: 'gogetssl_invoices_get', args: { invoice_id: '1403142' }, method: 'GET', path: '/api/invoice/1403142' },
  { tool: 'gogetssl_products_list', args: {}, method: 'GET', path: '/api/products' },
  { tool: 'gogetssl_products_list_ssl', args: {}, method: 'GET', path: '/api/products/ssl' },
  { tool: 'gogetssl_products_list_prices', args: {}, method: 'GET', path: '/api/products/all_prices' },
  { tool: 'gogetssl_products_get', args: { product_id: '45' }, method: 'GET', path: '/api/products/details/45' },
  { tool: 'gogetssl_lei_get_status', args: { order_id: '35' }, method: 'GET', path: '/api/lei/status/35/' },
  { tool: 'gogetssl_dcv_get_domain_emails', args: { domain: 'contoso.com' }, method: 'POST', path: '/api/tools/domain/emails', form: { domain: 'contoso.com' } },
  {
    tool: 'gogetssl_csr_decode',
    args: { csr: '-----BEGIN CERTIFICATE REQUEST-----\nMIICrTCC\n-----END CERTIFICATE REQUEST-----' },
    method: 'POST',
    path: '/api/tools/csr/decode',
    form: { csr: '-----BEGIN CERTIFICATE REQUEST-----\nMIICrTCC\n-----END CERTIFICATE REQUEST-----' },
    auth: false,
  },
];

beforeEach(() => {
  process.env.GOGETSSL_USERNAME = FAKE_USERNAME;
  process.env.GOGETSSL_API_PASSWORD = FAKE_API_PASSWORD;
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetAuthKeyCache();
  delete process.env.GOGETSSL_USERNAME;
  delete process.env.GOGETSSL_API_PASSWORD;
});

describe('endpoint catalog', () => {
  it('covers every tool exactly once', () => {
    expect(ROWS.map((r) => r.tool).sort()).toEqual(getDefaultToolset().tools.map((t) => t.name).sort());
  });

  it.each(ROWS)('$tool -> $method $path', async (row) => {
    const { apiCalls, authCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse({ success: true }))]);
    const res = await getDefaultToolset().dispatch(row.tool, row.args);
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(apiCalls()).toHaveLength(1);
    const call = apiCalls()[0];
    expect(call.method).toBe(row.method);
    expect(call.url.origin).toBe('https://my.gogetssl.com');
    expect(call.url.pathname).toBe(row.path);
    const query = [...call.url.searchParams];
    if (row.auth === false) {
      expect(authCalls()).toHaveLength(0);
      expect(query).toEqual(row.query ?? []);
    } else {
      expect(query).toEqual([['auth_key', FAKE_AUTH_KEY], ...(row.query ?? [])]);
    }
    expect(call.form).toEqual(row.form ?? {});
    if (row.method === 'POST') expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded');
  });

  it('optional parameters are omitted from the wire when not given', async () => {
    const { apiCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse([]))]);
    const ts = getDefaultToolset();
    for (const tool of ['gogetssl_orders_list', 'gogetssl_orders_list_ssl', 'gogetssl_invoices_list_by_period']) {
      const res = await ts.dispatch(tool, {});
      expect(res.isError, textOf(res)).toBeFalsy();
    }
    expect(apiCalls().map((c) => c.url.search)).toEqual([`?auth_key=${FAKE_AUTH_KEY}`, `?auth_key=${FAKE_AUTH_KEY}`, `?auth_key=${FAKE_AUTH_KEY}`]);
  });

  it('drops undeclared arguments (no base URL or extra params can reach the wire)', async () => {
    const { apiCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse({}))]);
    await getDefaultToolset().dispatch('gogetssl_account_get', { baseUrl: 'https://evil.example.net', auth_key: 'x', path: '/orders/ssl/reissue/1' });
    expect(apiCalls()[0].url.href).toBe(`https://my.gogetssl.com/api/account?auth_key=${FAKE_AUTH_KEY}`);
  });
});

describe('pagination (passthrough, never auto-paged)', () => {
  it('passes limit and offset through and returns the vendor page unchanged', async () => {
    const page = { orders: [{ order_id: '1', status: 'active' }], limit: 25, offset: 50, count: 1, success: true };
    const { apiCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse(page))]);
    const res = await getDefaultToolset().dispatch('gogetssl_orders_list_ssl', { limit: 25, offset: 50 });
    expect(JSON.parse(textOf(res))).toEqual(page);
    expect(apiCalls()).toHaveLength(1);
    expect(apiCalls()[0].url.searchParams.get('limit')).toBe('25');
    expect(apiCalls()[0].url.searchParams.get('offset')).toBe('50');
  });

  it('caps limit at 1000 and rejects negative offsets', async () => {
    const { apiCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse({ orders: [] }))]);
    const ts = getDefaultToolset();
    await ts.dispatch('gogetssl_orders_list_ssl', { limit: 50_000 });
    expect(apiCalls()[0].url.searchParams.get('limit')).toBe('1000');
    const bad = await ts.dispatch('gogetssl_orders_list_ssl', { offset: -1 });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/offset.*at least 0/);
    const zero = await ts.dispatch('gogetssl_orders_list_ssl', { limit: 0 });
    expect(zero.isError).toBe(true);
    expect(apiCalls()).toHaveLength(1);
  });

  it('accepts integer strings and rejects non-integers', async () => {
    const { apiCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse({ orders: [] }))]);
    const ts = getDefaultToolset();
    expect((await ts.dispatch('gogetssl_orders_list_ssl', { limit: '10' })).isError).toBeFalsy();
    expect((await ts.dispatch('gogetssl_orders_list_ssl', { limit: 1.5 })).isError).toBe(true);
    expect((await ts.dispatch('gogetssl_orders_list_ssl', { limit: 'ten' })).isError).toBe(true);
    expect(apiCalls()).toHaveLength(1);
  });
});

describe('enum and format validation', () => {
  it.each(['cancelled', 'ACTIVE ', 'all', ''])('orders_list rejects status %j without calling upstream', async (status) => {
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse([]))]);
    const res = await getDefaultToolset().dispatch('gogetssl_orders_list', { status });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it.each(['2026-1-01', '01/01/2026', '2026-01-01T00:00:00Z', 'yesterday'])('invoices_list_by_period rejects date %j', async (date) => {
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse({}))]);
    const res = await getDefaultToolset().dispatch('gogetssl_invoices_list_by_period', { date_from: date });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/YYYY-MM-DD/);
    expect(calls).toHaveLength(0);
  });

  it.each(['contoso', 'http://contoso.com', 'contoso.com/path', 'a b.com', '-bad.com', '*.contoso.com'])('dcv_get_domain_emails rejects domain %j', async (domain) => {
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse({}))]);
    const res = await getDefaultToolset().dispatch('gogetssl_dcv_get_domain_emails', { domain });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('orders_get_statuses validates each order ID and the list size', async () => {
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse({}))]);
    const ts = getDefaultToolset();
    for (const cids of [[], ['1,2'], ['../x'], ['1', ''], 'not-an-array', Array.from({ length: 101 }, (_, i) => String(i))]) {
      const res = await ts.dispatch('gogetssl_orders_get_statuses', { cids });
      expect(res.isError, JSON.stringify(cids)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it('csr_decode refuses anything containing a private key, and CSRs over 4000 characters', async () => {
    const { calls } = mockGoGetSsl([api(() => jsonResponse({}))]);
    const ts = getDefaultToolset();
    // PEM headers are assembled from labels so no literal private-key block exists in source (gitleaks private-key rule).
    for (const label of ['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'ENCRYPTED PRIVATE KEY']) {
      const res = await ts.dispatch('gogetssl_csr_decode', { csr: `-----BEGIN CERTIFICATE REQUEST-----\nabc\n-----END CERTIFICATE REQUEST-----\n-----BEGIN ${label}-----\nMIIE\n` });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/private key/i);
      expect(textOf(res)).not.toContain('MIIE');
    }
    const long = await ts.dispatch('gogetssl_csr_decode', { csr: 'x'.repeat(4001) });
    expect(long.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('path parameters', () => {
  it.each(['..', '.', '../account', 'a/b', 'a\\b', '%2e%2e', '%2F', '%5c', 'a\u0000b', 'a\nb', '', '   '])('rejects order_id %j before any upstream call', async (id) => {
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse({}))]);
    const res = await getDefaultToolset().dispatch('gogetssl_orders_get_status', { order_id: id });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/order_id/);
    expect(calls).toHaveLength(0);
  });

  it('rejects a non-string ID', async () => {
    const { calls } = mockGoGetSsl([authOk(), api(() => jsonResponse({}))]);
    const res = await getDefaultToolset().dispatch('gogetssl_invoices_get', { invoice_id: { $ne: 1 } });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('percent-encodes characters that are not path-safe', async () => {
    const { apiCalls } = mockGoGetSsl([authOk(), api(() => jsonResponse({}))]);
    await getDefaultToolset().dispatch('gogetssl_products_get', { product_id: 'a b?c#d' });
    expect(apiCalls()[0].url.pathname).toBe('/api/products/details/a%20b%3Fc%23d');
    expect(apiCalls()[0].url.search).toBe(`?auth_key=${FAKE_AUTH_KEY}`);
  });

  it('buildUrl refuses any path that would leave the fixed origin or prefix', () => {
    expect(buildUrl('/account').href).toBe('https://my.gogetssl.com/api/account');
    for (const path of ['//evil.example.net/x', '/../admin', '/account/../orders', 'account', '/a\\b']) {
      expect(() => buildUrl(path), path).toThrow(/outside the GoGetSSL API/);
    }
  });
});

describe('order status output', () => {
  it('drops admin/tech contact PII but keeps certificate, validation and organization fields', async () => {
    const upstream = {
      order_id: 98765432,
      status: 'active',
      domain: 'contoso.com',
      valid_from: '2026-04-13',
      valid_till: '2027-04-13',
      dcv_method: 'dns',
      crt_code: '-----BEGIN CERTIFICATE-----\nMIIG\n-----END CERTIFICATE-----',
      approver_emails: 'admin@contoso.com',
      admin_firstname: 'Jons',
      admin_lastname: 'Smits',
      admin_email: 'jons@contoso.com',
      admin_phone: '0852183528',
      admin_organization: 'Contoso Ltd',
      tech_firstname: 'Igor',
      tech_email: 'tech@contoso.com',
      tech_phone: '777888999',
      tech_organization: 'Contoso IT',
      org_city: 'Riga',
      san: [{ san_name: 'www.contoso.com', status: '2' }],
    };
    mockGoGetSsl([authOk(), api(() => jsonResponse(upstream))]);
    const res = await getDefaultToolset().dispatch('gogetssl_orders_get_status', { order_id: '98765432' });
    const body = JSON.parse(textOf(res));
    for (const key of ['admin_firstname', 'admin_lastname', 'admin_email', 'admin_phone', 'tech_firstname', 'tech_email', 'tech_phone']) {
      expect(body, key).not.toHaveProperty(key);
    }
    expect(body).toMatchObject({
      order_id: 98765432,
      status: 'active',
      valid_till: '2027-04-13',
      crt_code: upstream.crt_code,
      approver_emails: 'admin@contoso.com',
      admin_organization: 'Contoso Ltd',
      tech_organization: 'Contoso IT',
      org_city: 'Riga',
      san: upstream.san,
    });
    expect(textOf(res)).not.toContain('jons@contoso.com');
  });
});

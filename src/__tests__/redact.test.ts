import { describe, expect, it } from 'vitest';
import { maxUpstreamBytes } from '../config.js';
import { redactText, redactValue, REDACTED, renderSafe } from '../redact.js';
import { FAKE_API_PASSWORD, FAKE_AUTH_KEY } from './helpers.js';

describe('redaction', () => {
  it('removes known secrets and auth_key query values', () => {
    expect(redactText(`a ${FAKE_API_PASSWORD} b`, [FAKE_API_PASSWORD])).toBe(`a ${REDACTED} b`);
    expect(redactText(`GET /api/orders?auth_key=${FAKE_AUTH_KEY}&status=active`)).toBe(`GET /api/orders?auth_key=${REDACTED}&status=active`);
    expect(redactText('{"auth_key":"abc123"}')).toBe(`{"auth_key":"${REDACTED}"}`);
    expect(redactText('Authorization: Bearer abc.def-ghi')).toBe(`Authorization: ${REDACTED}`);
  });

  it('ignores secrets shorter than 4 characters (would shred normal text)', () => {
    expect(redactText('a b c', ['a'])).toBe('a b c');
  });

  it('redacts string values under credential-named keys and keeps certificate/order data', () => {
    expect(redactValue({ auth_key: 'k', key: 'k2', pass: 'p', api_password: 'p2', password: 'p3', nested: [{ authorization: 'Bearer y' }] })).toEqual({
      auth_key: REDACTED,
      key: REDACTED,
      pass: REDACTED,
      api_password: REDACTED,
      password: REDACTED,
      nested: [{ authorization: REDACTED }],
    });
    const order = { order_id: '1', 'Key Size': 2048, csr_code: '-----BEGIN CERTIFICATE REQUEST-----', crt_code: '-----BEGIN CERTIFICATE-----', md5: 'f772' };
    expect(redactValue(order)).toEqual(order);
  });

  it('serializes tool output compactly', () => {
    expect(renderSafe({ orders: [{ order_id: '1' }], count: 1 }, 10_000)).toBe('{"orders":[{"order_id":"1"}],"count":1}');
  });

  it('caps upstream bodies at 4 MiB by default', () => {
    delete process.env.GOGETSSL_MAX_UPSTREAM_BYTES;
    expect(maxUpstreamBytes()).toBe(4 * 1024 * 1024);
  });

  it('redacts before truncating so a secret cannot survive as a prefix', () => {
    const out = renderSafe(`${'x'.repeat(10)}${FAKE_API_PASSWORD}`, 30, [FAKE_API_PASSWORD]);
    expect(out).not.toContain(FAKE_API_PASSWORD.slice(0, 12));
  });
});

describe('oversized lists', () => {
  const order = (i: number) => ({ order_id: String(1000 + i), status: 'active', valid_till: '2027-01-01', common_name: `client${i}.example.com` });

  it('a paged object keeps limit/offset/count and drops items from the end of its one list', () => {
    const page = { orders: Array.from({ length: 200 }, (_, i) => order(i)), limit: 200, offset: 400, count: 200, success: true };
    const out = JSON.parse(renderSafe(page, 2000));
    expect(out).toMatchObject({ limit: 200, offset: 400, count: 200, success: true, truncated: true, total_items: 200 });
    expect(out.orders.length).toBe(out.returned_items);
    expect(out.orders.length).toBeGreaterThan(0);
    expect(out.orders[0]).toEqual(order(0));
    expect(out.truncation_hint).toMatch(/limit/);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(2000);
  });

  it('a top-level array is wrapped as items with a hint, still valid JSON', () => {
    const list = Array.from({ length: 200 }, (_, i) => order(i));
    const out = JSON.parse(renderSafe(list, 2000));
    expect(out.truncated).toBe(true);
    expect(out.total_items).toBe(200);
    expect(out.items.length).toBe(out.returned_items);
    expect(out.items[0]).toEqual(order(0));
    expect(out.truncation_hint).toMatch(/status/);
  });

  it('falls back to text truncation when there is no single list to shrink', () => {
    const out = renderSafe({ a: 'x'.repeat(5000) }, 100);
    expect(out).toMatch(/\[truncated: \d+ more characters omitted/);
  });
});

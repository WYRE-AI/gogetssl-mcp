#!/usr/bin/env node
// Spawns the built stdio server (dist/index.js) and checks the tool surface
// plus input handling. Makes no network call: the upstream host is fixed, so
// every tool call made here is one the server must refuse before any request
// (missing credentials, a path-traversal ID, a private key in a CSR).
// Upstream round-trips are covered by the mocked tests in src/__tests__.
// Usage: npm run build && npm run smoke
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SMOKE_PASSWORD = 'ggs-smoke-api-password-not-real-0000';

const EXPECTED = [
  'gogetssl_account_get',
  'gogetssl_account_get_balance',
  'gogetssl_account_get_total_orders',
  'gogetssl_csr_decode',
  'gogetssl_dcv_get_domain_emails',
  'gogetssl_invoices_get',
  'gogetssl_invoices_list',
  'gogetssl_invoices_list_by_period',
  'gogetssl_invoices_list_unpaid',
  'gogetssl_lei_get_status',
  'gogetssl_orders_get_invoice',
  'gogetssl_orders_get_status',
  'gogetssl_orders_get_statuses',
  'gogetssl_orders_list',
  'gogetssl_orders_list_ssl',
  'gogetssl_orders_list_unpaid',
  'gogetssl_products_get',
  'gogetssl_products_list',
  'gogetssl_products_list_prices',
  'gogetssl_products_list_ssl',
];

function fail(message) {
  console.error(`smoke-stdio: FAIL - ${message}`);
  process.exitCode = 1;
}

async function withServer(env, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: { PATH: process.env.PATH ?? '', LOG_LEVEL: 'error', ...env },
  });
  const client = new Client({ name: 'smoke', version: '0.0.0' });
  try {
    await client.connect(transport);
    await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

const textOf = (result) => result.content?.[0]?.text ?? '';

try {
  await withServer({}, async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    if (tools.length !== 20) fail(`expected 20 tools, got ${tools.length}`);
    if (JSON.stringify(names) !== JSON.stringify(EXPECTED)) fail(`tool names differ: ${names.join(', ')}`);
    if (!tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)) fail('a tool is not annotated read-only');

    const missing = await client.callTool({ name: 'gogetssl_account_get', arguments: {} });
    if (!missing.isError || !/GOGETSSL_USERNAME and GOGETSSL_API_PASSWORD/.test(textOf(missing))) fail(`missing credentials not reported: ${textOf(missing).slice(0, 200)}`);

    const unknown = await client.callTool({ name: 'gogetssl_orders_cancel', arguments: {} });
    if (!unknown.isError) fail('unknown tool did not error');
  });

  await withServer({ GOGETSSL_USERNAME: 'smoke@example.com', GOGETSSL_API_PASSWORD: SMOKE_PASSWORD }, async (client) => {
    const traversal = await client.callTool({ name: 'gogetssl_orders_get_status', arguments: { order_id: '../account' } });
    if (!traversal.isError || !/order_id/.test(textOf(traversal))) fail(`path traversal not refused: ${textOf(traversal).slice(0, 200)}`);

    const privateKey = await client.callTool({
      name: 'gogetssl_csr_decode',
      arguments: { csr: '-----BEGIN PRIVATE KEY-----\nMIIEsmoke\n-----END PRIVATE KEY-----' },
    });
    if (!privateKey.isError || !/private key/i.test(textOf(privateKey))) fail(`private key not refused: ${textOf(privateKey).slice(0, 200)}`);
    if (textOf(traversal).includes(SMOKE_PASSWORD) || textOf(privateKey).includes(SMOKE_PASSWORD)) fail('password leaked into tool output');
  });

  if (!process.exitCode) console.log('smoke-stdio: OK (20 read-only tools; missing credentials, path traversal and private keys refused without a network call)');
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

/**
 * The 20 GoGetSSL API v1 read endpoints this server exposes, one tool each,
 * all read tier. Paths and parameter names follow the official Postman
 * collection (documenter.getpostman.com/view/5593375/T1LHFp7m); review
 * changes against it line by line.
 *
 * Deliberately absent: every order, renew, SAN add-on, reissue, cancel, LEI
 * create/renew/confirm, free-EV claim and DCV change method; the GET methods
 * with side effects (resend_validation_email, recheck-caa); revalidate and
 * resend; and csr/generate, which returns a private key.
 */
import { ArgumentError } from '../types.js';
import { endpointTool, type Endpoint, type Format } from './endpoint.js';
import type { ToolDef } from './types.js';

// ---- shared parameters ----------------------------------------------------

const ORDER_ID = 'GoGetSSL order ID (numeric), e.g. from gogetssl_orders_list.';
const DATE: Format = { re: /^\d{4}-\d{2}-\d{2}$/, hint: 'a date in YYYY-MM-DD format' };
const NUMERIC_ORDER_ID: Format = { re: /^\d{1,20}$/, hint: 'a numeric GoGetSSL order ID' };
const FQDN: Format = {
  re: /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i,
  hint: 'a fully qualified domain name such as example.com (no scheme, path, or wildcard)',
};

/** Statuses getOrderCommonDetails accepts as a filter (the docs list exactly these five). */
const ORDER_STATUS_FILTER = ['active', 'processing', 'expired', 'revoked', 'rejected'] as const;

/** The vendor's examples use 1000 and it echoes limit=1000 by default; no larger maximum is documented. */
const MAX_ORDERS_PAGE = 1000;

/** getOrderStatus returns admin/tech contact details (names, emails, phones, addresses); these personal fields are dropped. */
const PERSONAL_CONTACT_FIELD = /^(admin|tech)_(firstname|lastname|email|phone|fax|title|addressline\d|city|country|postalcode|region)$/;

function withoutContactPii(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  return Object.fromEntries(Object.entries(body).filter(([key]) => !PERSONAL_CONTACT_FIELD.test(key)));
}

function refusePrivateKey(value: string, key: string): void {
  if (/PRIVATE KEY/i.test(value)) {
    throw new ArgumentError(`"${key}" contains a private key. Never send a private key; pass only the -----BEGIN CERTIFICATE REQUEST----- block.`);
  }
}

// ---- endpoints ------------------------------------------------------------

const ENDPOINTS: Endpoint[] = [
  // Account
  {
    name: 'gogetssl_account_get',
    description:
      'Get the GoGetSSL reseller account details (company, contact email, reseller plan, currency). Use it as the connection test and to confirm which account the credentials belong to.',
    path: '/account',
  },
  {
    name: 'gogetssl_account_get_balance',
    description: 'Get the available prepaid account balance and its currency. Orders are paid from this balance.',
    path: '/account/balance',
  },
  {
    name: 'gogetssl_account_get_total_orders',
    description: "Get the number of orders with status 'active' on the account.",
    path: '/account/total_orders',
  },

  // Orders and certificates
  {
    name: 'gogetssl_orders_list',
    description:
      'List every certificate order with order_id, status, valid_from, valid_till (expiry date, YYYY-MM-DD; null or 0000-00-00 until issued) and common_name. ' +
      'This is the main tool for certificate expiry tracking. GoGetSSL has no per-client scoping: group by common_name to see certificates per client domain. ' +
      'Filter with status to keep the response small. Not paginated by the vendor.',
    path: '/orders',
    params: {
      status: { type: 'string', enum: ORDER_STATUS_FILTER, description: 'Only orders with this status. Omit for all orders.' },
    },
  },
  {
    name: 'gogetssl_orders_list_ssl',
    description:
      'List all SSL orders with order_id and status, paged with limit and offset. The response echoes limit, offset and count. ' +
      'The server never pages automatically: call again with offset + limit for the next page. Use gogetssl_orders_list for expiry dates.',
    path: '/orders/ssl/all',
    params: {
      limit: { type: 'integer', minimum: 1, maximum: MAX_ORDERS_PAGE, description: `Orders per page (1-${MAX_ORDERS_PAGE}; larger values are capped). Vendor default 1000.` },
      offset: { type: 'integer', minimum: 0, description: 'Number of orders to skip (0 for the first page).' },
    },
  },
  {
    name: 'gogetssl_orders_get_status',
    description:
      'Get full detail for one order: status, domain and SANs, product, validity (valid_from/valid_till, begin_date/end_date), reissue/renew flags, ' +
      'domain validation status and method, and when active the certificate (crt_code), CA bundle (ca_code) and CSR (public material, never a private key). ' +
      'Personal admin/tech contact fields (names, emails, phones, addresses) are removed; organization names are kept.',
    path: '/orders/status/{order_id}',
    pathParams: { order_id: ORDER_ID },
    transform: withoutContactPii,
  },
  {
    name: 'gogetssl_orders_get_statuses',
    description:
      "Get the status of several orders in one call, plus the expiry date ('expires') for orders that are active. Read-only lookup (the vendor method is a POST).",
    method: 'POST',
    path: '/orders/statuses',
    params: {
      cids: { type: 'list', required: true, item: NUMERIC_ORDER_ID, maxItems: 100, description: 'Order IDs to look up (1-100). Sent comma-separated.' },
    },
  },
  {
    name: 'gogetssl_orders_list_unpaid',
    description: 'List unpaid orders (id, total_price, currency, date).',
    path: '/orders/list/unpaid',
  },
  {
    name: 'gogetssl_orders_get_invoice',
    description: 'Get the invoice for one order (number, totals, status, payment method).',
    path: '/orders/invoice/{order_id}',
    pathParams: { order_id: ORDER_ID },
  },

  // Invoices
  {
    name: 'gogetssl_invoices_list',
    description: 'List all invoices on the reseller account.',
    path: '/account/invoices',
  },
  {
    name: 'gogetssl_invoices_list_unpaid',
    description: 'List invoices with status unpaid.',
    path: '/account/invoices/unpaid',
  },
  {
    name: 'gogetssl_invoices_list_by_period',
    description:
      'List invoices with their line items (order_id, product_name, period, subtotal) for a date window of at most 365 days. ' +
      'Without dates the vendor returns the last 365 days. Useful for per-client billing reconciliation.',
    path: '/invoice',
    params: {
      date_from: { type: 'string', format: DATE, description: 'Start date, YYYY-MM-DD.' },
      date_till: { type: 'string', format: DATE, description: 'End date, YYYY-MM-DD. The window may span at most 365 days.' },
    },
  },
  {
    name: 'gogetssl_invoices_get',
    description: 'Get one invoice with its line items.',
    path: '/invoice/{invoice_id}',
    pathParams: { invoice_id: 'GoGetSSL invoice ID (numeric), e.g. from gogetssl_invoices_list.' },
  },

  // Products
  {
    name: 'gogetssl_products_list',
    description: 'List the SSL product catalog: periods, and wildcard, SAN and DCV support per product.',
    path: '/products',
  },
  {
    name: 'gogetssl_products_list_ssl',
    description: 'List SSL products with brand, validation type, and partner and vendor prices per period.',
    path: '/products/ssl',
  },
  {
    name: 'gogetssl_products_list_prices',
    description: 'List the partner price of every product per period.',
    path: '/products/all_prices',
  },
  {
    name: 'gogetssl_products_get',
    description: 'Get the full spec of one product: pricing, warranty, free reissues, refund days, SAN and wildcard support.',
    path: '/products/details/{product_id}',
    pathParams: { product_id: 'GoGetSSL product ID (numeric), e.g. from gogetssl_products_list.' },
  },

  // LEI
  {
    name: 'gogetssl_lei_get_status',
    description: 'Get the status of an LEI (Legal Entity Identifier) order, its LEI code, and its validity dates.',
    path: '/lei/status/{order_id}/',
    pathParams: { order_id: 'GoGetSSL LEI order ID (numeric).' },
  },

  // Domain control validation
  {
    name: 'gogetssl_dcv_get_domain_emails',
    description:
      'List the approver email addresses GoGetSSL accepts for email domain control validation of a domain (admin@, hostmaster@, ...). ' +
      'Read-only lookup (the vendor method is a POST); it does not change any order.',
    method: 'POST',
    path: '/tools/domain/emails',
    params: {
      domain: { type: 'string', required: true, format: FQDN, maxLength: 253, description: 'Fully qualified domain name, e.g. example.com.' },
    },
  },

  // CSR
  {
    name: 'gogetssl_csr_decode',
    description:
      'Decode and check a certificate signing request (CSR): common name, organization, SANs, key size and hashes. ' +
      'Pass only the public -----BEGIN CERTIFICATE REQUEST----- block; input containing a private key is refused. Sends no auth key.',
    method: 'POST',
    path: '/tools/csr/decode',
    auth: false,
    params: {
      csr: { type: 'string', required: true, maxLength: 4000, check: refusePrivateKey, description: 'PEM-encoded CSR (up to 4000 characters).' },
    },
  },
];

export const CATALOG_TOOLS: readonly ToolDef[] = ENDPOINTS.map(endpointTool);

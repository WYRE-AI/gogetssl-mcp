/**
 * The only path to the GoGetSSL API. The host is a compile-time constant
 * (never tenant-supplied), so there is no base-URL, host-allowlist, or
 * DNS-pinning layer; what remains is the request contract:
 * - fixed headers, redirect: "manual", and every 3xx is an error;
 * - the URL is built from an already-encoded path and checked to stay on
 *   https://my.gogetssl.com at exactly /api<path>;
 * - response bodies are bounded while streaming;
 * - GoGetSSL sends errors as {error: true, message, description}, sometimes
 *   with HTTP 200, so the body is checked as well as the status.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { maxUpstreamBytes, requestTimeoutMs } from './config.js';
import { ArgumentError, GoGetSslApiError } from './types.js';
import { VERSION } from './version.js';

export const GOGETSSL_ORIGIN = 'https://my.gogetssl.com';
export const API_PREFIX = '/api';

const callerSignal = new AsyncLocalStorage<AbortSignal>();

/** Runs fn with the MCP request's cancellation signal, so upstream calls abort when the client cancels or disconnects. */
export function runWithAbortSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return signal ? callerSignal.run(signal, fn) : fn();
}

function requestSignal(): AbortSignal {
  const timeout = AbortSignal.timeout(requestTimeoutMs());
  const caller = callerSignal.getStore();
  return caller ? AbortSignal.any([timeout, caller]) : timeout;
}

export interface UpstreamRequest {
  method: 'GET' | 'POST';
  /** Path below /api with every dynamic segment already validated and percent-encoded. */
  path: string;
  query?: Record<string, string | undefined>;
  /** POST form fields, sent as application/x-www-form-urlencoded. */
  form?: Record<string, string>;
}

export function buildUrl(path: string, query: UpstreamRequest['query'] = {}): URL {
  const fullPath = `${API_PREFIX}${path}`;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.append(key, value);
  }
  const qs = params.toString();
  const url = new URL(`${fullPath}${qs ? `?${qs}` : ''}`, GOGETSSL_ORIGIN);
  if (!path.startsWith('/') || path.includes('//') || url.origin !== GOGETSSL_ORIGIN || url.pathname !== fullPath) {
    throw new ArgumentError('Refusing to call a path outside the GoGetSSL API.');
  }
  return url;
}

export async function send(req: UpstreamRequest): Promise<unknown> {
  const url = buildUrl(req.path, req.query);
  const label = `${req.method} ${req.path}`;
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': `gogetssl-mcp/${VERSION}` };
  let body: string | undefined;
  if (req.method === 'POST') {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(req.form ?? {}).toString();
  }

  let res: Response;
  try {
    res = await fetch(url, { method: req.method, headers, body, redirect: 'manual', signal: requestSignal() });
  } catch (err) {
    const aborted = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new GoGetSslApiError(aborted ? 'The GoGetSSL API request timed out or was cancelled.' : 'Could not reach the GoGetSSL API (network error).');
  }

  if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
    await res.body?.cancel().catch(() => undefined);
    throw new GoGetSslApiError(`GoGetSSL API answered ${label} with a redirect (HTTP ${res.status}); refusing to follow it.`, res.status);
  }

  let text: string;
  try {
    text = await readBoundedText(res, maxUpstreamBytes());
  } catch (err) {
    if (res.ok) throw err;
    text = '';
  }
  let parsed: unknown = null;
  let isJson = true;
  try {
    parsed = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    isJson = false;
  }

  const envelope = isJson ? errorEnvelope(parsed) : undefined;
  if (!res.ok || envelope) throw vendorError(res, label, envelope ?? { message: isJson ? undefined : text.trim() || undefined });
  if (!isJson) throw new GoGetSslApiError(`GoGetSSL API returned a non-JSON body for ${label}.`, res.status);
  return parsed;
}

interface ErrorFields {
  message?: string;
  description?: string;
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** GoGetSSL's error shapes: {error: true, message, description}, or {success: false, csrResult: {errorMessage}} from decodeCSR. */
function errorEnvelope(body: unknown): ErrorFields | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const b = body as { error?: unknown; success?: unknown; message?: unknown; description?: unknown; csrResult?: { errorMessage?: unknown } };
  if (b.error !== true && b.success !== false) return undefined;
  return { message: nonEmpty(b.message) ?? nonEmpty(b.csrResult?.errorMessage), description: nonEmpty(b.description) };
}

const MAX_VENDOR_MESSAGE = 1000;

function vendorError(res: Response, label: string, fields: ErrorFields): GoGetSslApiError {
  const status = res.status;
  // GoGetSSL documents no request ID; pass one through if a proxy in front of it adds the common header.
  const requestId = res.headers.get('x-request-id') ?? undefined;
  const authKeyRejected = status === 401 || status === 403 || /auth.?key/i.test(fields.message ?? '');
  const hint =
    status === 401 || status === 403
      ? ': the auth key or login was rejected'
      : status === 404
        ? ': not found'
        : status === 429
          ? ': rate limited'
          : '';
  const retryAfter = status === 429 ? Number.parseInt(res.headers.get('retry-after') ?? '', 10) : Number.NaN;
  const { message, description } = fields;
  const parts = [
    `GoGetSSL API error (HTTP ${status}) on ${label}${hint}.`,
    message?.slice(0, MAX_VENDOR_MESSAGE),
    description && description !== message ? description.slice(0, MAX_VENDOR_MESSAGE) : undefined,
    Number.isFinite(retryAfter) ? `Retry after ${retryAfter}s.` : undefined,
    requestId ? `(request_id: ${requestId})` : undefined,
  ];
  return new GoGetSslApiError(parts.filter(Boolean).join(' '), status, requestId, authKeyRejected);
}

/** Reads a response body as text, cancelling the stream as soon as it exceeds maxBytes. */
async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const tooLarge = () => new GoGetSslApiError(`GoGetSSL API response exceeded ${maxBytes} bytes; narrow the query with a status filter, limit, or a shorter date range.`);
  const declared = Number.parseInt(res.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

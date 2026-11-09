import { vi } from 'vitest';
import type { CallToolResult } from '../tools/types.js';

/**
 * Every fake credential used by the test suite lives here. .gitleaks.toml
 * allowlists these exact strings and nothing broader.
 */
export const FAKE_USERNAME = 'reseller@example.com';
export const FAKE_API_PASSWORD = 'ggs-test-api-password-not-real-1234567890';
export const FAKE_ENV_API_PASSWORD = 'ggs-env-password-must-not-be-used-0000';
export const FAKE_AUTH_KEY = 'ggs-test-auth-key-not-real-abcdef0123456789';
export const FAKE_AUTH_KEY_2 = 'ggs-test-auth-key-not-real-second-9876543210';
export const FAKE_S2S_SECRET = 'test-s2s-7Hq2Lw9Zr4Kx8Mv3Nb6Pc1Td5Fg0Yj';

export const CREDS = { username: FAKE_USERNAME, apiPassword: FAKE_API_PASSWORD };

export const ORIGIN = 'https://my.gogetssl.com';

export function textOf(result: CallToolResult): string {
  const block = result.content?.[0];
  if (!block || block.type !== 'text') throw new Error(`Expected text content, got ${JSON.stringify(block)}`);
  return block.text;
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/** GoGetSSL's error envelope. It is sent with HTTP 200 by some methods, so the status is a parameter. */
export function vendorError(status: number, message: string, description = '', headers: Record<string, string> = {}): Response {
  return jsonResponse({ error: true, message, description }, status, headers);
}

export interface RecordedCall {
  method: string;
  url: URL;
  headers: Record<string, string>;
  redirect: RequestRedirect | undefined;
  /** Decoded form fields for POST requests. */
  form: Record<string, string>;
}

export type Route = (call: RecordedCall) => Response | undefined | Promise<Response | undefined>;

/**
 * Stubs globalThis.fetch as the GoGetSSL API. Unmatched requests answer 599
 * so a wrong path fails the test loudly instead of looking like a vendor 404.
 */
export function mockGoGetSsl(routes: Route[] = []) {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const form = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''));
    const call: RecordedCall = { method: init?.method ?? 'GET', url, headers, redirect: init?.redirect, form };
    calls.push(call);
    for (const route of routes) {
      const response = await route(call);
      if (response) return response;
    }
    return new Response(`unmatched ${call.method} ${url.pathname}`, { status: 599 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock, apiCalls: () => calls.filter((c) => c.url.pathname !== '/api/auth'), authCalls: () => calls.filter((c) => c.url.pathname === '/api/auth') };
}

/** Answers POST /api/auth with a session key. */
export function authOk(key = FAKE_AUTH_KEY): Route {
  return (call) => (call.method === 'POST' && call.url.pathname === '/api/auth' ? jsonResponse({ key }) : undefined);
}

/** Answers every non-auth request with the given response factory. */
export function api(respond: (call: RecordedCall) => Response): Route {
  return (call) => (call.url.pathname === '/api/auth' ? undefined : respond(call));
}

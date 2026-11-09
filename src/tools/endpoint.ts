/**
 * Builds a read-only tool from a declarative description of one GoGetSSL
 * endpoint, so every tool validates, encodes, and sends parameters the same
 * way:
 * - each `{name}` in the path is a required ID, validated and percent-encoded;
 * - `params` go on the query string for GET and in the form body for POST
 *   (the documented side-effect-free lookups), always as strings;
 * - integers above `maximum` are capped; strings are checked against their
 *   enum or pattern; a `list` is sent comma-separated, as the vendor expects.
 */
import type { Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { gogetsslCall } from '../client.js';
import { ArgumentError } from '../types.js';
import { pathSegment } from '../validate.js';
import type { ToolArgs, ToolDef } from './types.js';

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

type Common = { description: string; required?: boolean };

/** A format check: the regex and how to describe it in an error. */
export interface Format {
  re: RegExp;
  hint: string;
}

export type StringParam = Common & {
  type: 'string';
  enum?: readonly string[];
  format?: Format;
  maxLength?: number;
  /** Extra validation; throws ArgumentError. */
  check?: (value: string, key: string) => void;
};
export type IntegerParam = Common & { type: 'integer'; minimum: number; maximum?: number };
export type ListParam = Common & { type: 'list'; item: Format; maxItems: number };
export type Param = StringParam | IntegerParam | ListParam;

export interface Endpoint {
  name: string;
  description: string;
  /** GET unless stated; POST only for documented read-only lookups. */
  method?: 'GET' | 'POST';
  /** Path below /api, e.g. `/orders/status/{order_id}`. */
  path: string;
  /** Description for each `{placeholder}` in `path`. */
  pathParams?: Record<string, string>;
  /** Query parameters (GET) or form fields (POST), named as on the wire. */
  params?: Record<string, Param>;
  /** false for the one method that needs no login (decodeCSR): no auth_key is sent. */
  auth?: false;
  /** Applied to the vendor response before redaction and truncation. */
  transform?: (body: unknown) => unknown;
}

const MAX_STRING = 1000;

function schemaFor(p: Param): Record<string, unknown> {
  switch (p.type) {
    case 'string':
      if (p.enum) return { type: 'string', description: p.description, enum: [...p.enum] };
      return { type: 'string', description: p.description, maxLength: p.maxLength ?? MAX_STRING, ...(p.format ? { pattern: p.format.re.source } : {}) };
    case 'integer':
      return { type: 'integer', description: p.description, minimum: p.minimum, ...(p.maximum !== undefined ? { maximum: p.maximum } : {}) };
    case 'list':
      return { type: 'array', description: p.description, minItems: 1, maxItems: p.maxItems, items: { type: 'string', pattern: p.item.re.source } };
  }
}

function checkString(value: unknown, key: string, p: StringParam): string {
  if (typeof value !== 'string' || value.trim() === '') throw new ArgumentError(`"${key}" must be a non-empty string.`);
  const s = value.trim();
  const max = p.maxLength ?? MAX_STRING;
  if (s.length > max) throw new ArgumentError(`"${key}" is too long (max ${max} characters).`);
  if (p.enum && !p.enum.includes(s)) throw new ArgumentError(`"${key}" must be one of: ${p.enum.join(', ')}.`);
  if (p.format && !p.format.re.test(s)) throw new ArgumentError(`"${key}" must be ${p.format.hint}.`);
  p.check?.(s, key);
  return s;
}

function wireValue(key: string, p: Param, value: unknown): string {
  switch (p.type) {
    case 'string':
      return checkString(value, key, p);
    case 'integer': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isInteger(n)) throw new ArgumentError(`"${key}" must be an integer.`);
      if (n < p.minimum) throw new ArgumentError(`"${key}" must be at least ${p.minimum}.`);
      return String(p.maximum !== undefined ? Math.min(n, p.maximum) : n);
    }
    case 'list': {
      if (!Array.isArray(value) || value.length === 0) throw new ArgumentError(`"${key}" must be a non-empty array of strings.`);
      if (value.length > p.maxItems) throw new ArgumentError(`"${key}" accepts at most ${p.maxItems} values.`);
      const items = value.map((item, i) => {
        if (typeof item !== 'string' || !p.item.re.test(item.trim())) throw new ArgumentError(`"${key}[${i}]" must be ${p.item.hint}.`);
        return item.trim();
      });
      return items.join(',');
    }
  }
}

export function endpointTool(spec: Endpoint): ToolDef {
  const method = spec.method ?? 'GET';
  const pathParams = spec.pathParams ?? {};
  const placeholders = [...spec.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  if (placeholders.join() !== Object.keys(pathParams).join()) {
    throw new Error(`${spec.name}: pathParams must match the placeholders in ${spec.path}.`);
  }
  const params = spec.params ?? {};

  const properties: Record<string, object> = {};
  for (const [key, description] of Object.entries(pathParams)) properties[key] = { type: 'string', minLength: 1, maxLength: 256, description };
  for (const [key, p] of Object.entries(params)) properties[key] = schemaFor(p);
  const required = [...placeholders, ...Object.entries(params).filter(([, p]) => p.required).map(([key]) => key)];

  const tool: Tool = {
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: READ_ONLY,
  };

  return {
    tier: 'read',
    tool,
    handler: async (args: ToolArgs, creds) => {
      const path = spec.path.replace(/\{(\w+)\}/g, (_match, key: string) => pathSegment(args[key], key));
      const values: Record<string, string> = {};
      for (const [key, p] of Object.entries(params)) {
        const value = args[key];
        if (value === undefined || value === null) {
          if (p.required) throw new ArgumentError(`"${key}" is required.`);
          continue;
        }
        values[key] = wireValue(key, p, value);
      }
      const request = method === 'POST' ? { method, path, form: values } : { method, path, query: values };
      const body = await gogetsslCall(creds, request, spec.auth !== false);
      return spec.transform ? spec.transform(body) : body;
    },
  };
}

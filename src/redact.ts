/**
 * Output hygiene for anything returned to the model or written to logs.
 * Order matters: redact first, then truncate, so a secret straddling the
 * truncation boundary can never survive as a partial prefix.
 *
 * The secrets are the API password and the auth_key session key. Both are
 * caught by exact match (the values in use for this request and in env), and
 * the auth key also by shape wherever it appears as `auth_key=...` (it rides
 * in the query string) or `pass=...` (the /auth form body).
 */

export const REDACTED = '[REDACTED]';

/** Normalized (lower-case, no `_`/`-`) key names whose string values are credentials. */
const SENSITIVE_KEYS = new Set(['authkey', 'key', 'pass', 'password', 'apipassword', 'xgogetsslapipassword', 'authorization', 'secret', 'clientsecret']);

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''));
}

/** Recursively replaces string values under credential-named keys. Returns a new value; the input is not mutated. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 64) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) && typeof v === 'string' && v.length > 0 ? REDACTED : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

const TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/\b(auth_key|pass)=[^&\s"'<>]+/gi, `$1=${REDACTED}`],
  [/("(?:auth_key|pass|password)"\s*:\s*")[^"]*"/gi, `$1${REDACTED}"`],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, REDACTED],
];

/** Exact removal of any secrets known for this request, then shape-based redaction. */
export function redactText(text: string, knownSecrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join(REDACTED);
  }
  for (const [pattern, replacement] of TEXT_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[truncated: ${omitted} more characters omitted. Narrow the query with a status filter, limit/offset, or a shorter date range.]`;
}

/**
 * Fits a list response under the cap by dropping items from the end of its
 * one list while keeping every other top-level field (limit, offset, count,
 * success). A top-level array is wrapped as `items`. Returns undefined when
 * there is no single list to shrink or even an empty one does not fit.
 */
function shrinkList(value: unknown, maxChars: number, render: (v: unknown) => string): string | undefined {
  const wrapped = Array.isArray(value) ? { items: value } : value;
  if (!wrapped || typeof wrapped !== 'object') return undefined;
  const lists = Object.entries(wrapped).filter(([, v]) => Array.isArray(v));
  if (lists.length !== 1) return undefined;
  const [field, items] = lists[0] as [string, unknown[]];
  const total = items.length;
  const build = (n: number) =>
    render({
      ...wrapped,
      [field]: items.slice(0, n),
      truncated: true,
      returned_items: n,
      total_items: total,
      truncation_hint:
        `Only the first ${n} of ${total} items fit in the response. To see the rest, narrow the request: ` +
        'a status filter, a smaller limit with offset, or a shorter date range.',
    });
  if (build(0).length > maxChars) return undefined;
  // Output length only grows with n, so binary-search the largest n that fits.
  let lo = 0;
  let hi = total - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (build(mid).length <= maxChars) lo = mid;
    else hi = mid - 1;
  }
  return build(lo);
}

/**
 * Serializes, redacts, then fits the cap. The single exit path for tool
 * output. Length is measured on the redacted text. An oversized list is
 * shrunk structurally; anything else is cut as text.
 */
export function renderSafe(value: unknown, maxChars: number, knownSecrets: readonly (string | undefined)[] = []): string {
  if (typeof value === 'string') return truncate(redactText(value, knownSecrets), maxChars);
  const render = (v: unknown) => redactText(JSON.stringify(v) ?? 'null', knownSecrets);
  const redacted = redactValue(value);
  const text = render(redacted);
  if (text.length <= maxChars) return text;
  return shrinkList(redacted, maxChars, render) || truncate(text, maxChars);
}

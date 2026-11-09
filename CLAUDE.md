# gogetssl-mcp

Read-only MCP sidecar for the GoGetSSL reseller API v1 (WYREAI-571). Fixed-host fleet pattern, cloned from WYRE-AI/anthropic-admin-mcp.

- Catalog: `src/tools/catalog.ts` (one declarative entry per endpoint). Only read endpoints; write methods stay out of this repo until Conduit write controls exist.
- Request path: `src/upstream.ts` (only `fetch`), `src/auth.ts` (login + key cache), `src/client.ts` (credential scope + one retry).
- Gates: `npm ci --ignore-scripts && npm run build && npm test && npm run lint && npm run lint:destructive && npm run typecheck && npm run smoke`.

## Learnings - 2026-11-09

- GoGetSSL returns errors as `{"error": true, "message", "description"}`, and some methods (including `/auth` "Wrong username/password") send them with HTTP 200. Always check the body, not just the status. `decodeCSR` instead returns `{"success": false, "csrResult": {"errorMessage"}}`.
- An invalid `auth_key` returns HTTP 403 `{"error":true,"message":"Auth key is not valid"}`. Response headers are only `server: nginx`, `content-type`, `cache-control`: there is no request ID.
- The auth key travels as `?auth_key=` in the URL (no header option), so URLs must never reach logs or error text; redaction also matches `auth_key=` by shape.
- `getOrderStatus` returns admin/tech contact PII; it is stripped in the catalog `transform`.
- No sandbox host exists (sandbox.gogetssl.com does not resolve); the Postman collection JSON is at `https://documenter.gw.postman.com/api/collections/5593375/T1LHFp7m`.

# GoGetSSL MCP Server

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server for the [GoGetSSL reseller API](https://documenter.getpostman.com/view/5593375/T1LHFp7m) (v1). It gives an MSP the inventory view of its SSL reseller account: which certificates exist, when they expire, what is unpaid, and what products cost.

Every tool reads from the fixed host `https://my.gogetssl.com/api`. Nothing here can order, renew, reissue, cancel, or change validation for a certificate.

## Tools

| # | Tool | Endpoint |
| --- | --- | --- |
| 1 | `gogetssl_account_get` | `GET /account` (connection test) |
| 2 | `gogetssl_account_get_balance` | `GET /account/balance` |
| 3 | `gogetssl_account_get_total_orders` | `GET /account/total_orders` |
| 4 | `gogetssl_orders_list` | `GET /orders` (order_id, status, valid_from, **valid_till**, common_name; optional `status`) |
| 5 | `gogetssl_orders_list_ssl` | `GET /orders/ssl/all` (`limit`, `offset`) |
| 6 | `gogetssl_orders_get_status` | `GET /orders/status/{order_id}` (contact PII removed) |
| 7 | `gogetssl_orders_get_statuses` | `POST /orders/statuses` (read-only bulk lookup; `cids`) |
| 8 | `gogetssl_orders_list_unpaid` | `GET /orders/list/unpaid` |
| 9 | `gogetssl_orders_get_invoice` | `GET /orders/invoice/{order_id}` |
| 10 | `gogetssl_invoices_list` | `GET /account/invoices` |
| 11 | `gogetssl_invoices_list_unpaid` | `GET /account/invoices/unpaid` |
| 12 | `gogetssl_invoices_list_by_period` | `GET /invoice` (`date_from`, `date_till`, at most 365 days) |
| 13 | `gogetssl_invoices_get` | `GET /invoice/{invoice_id}` |
| 14 | `gogetssl_products_list` | `GET /products` |
| 15 | `gogetssl_products_list_ssl` | `GET /products/ssl` |
| 16 | `gogetssl_products_list_prices` | `GET /products/all_prices` |
| 17 | `gogetssl_products_get` | `GET /products/details/{product_id}` |
| 18 | `gogetssl_lei_get_status` | `GET /lei/status/{order_id}/` |
| 19 | `gogetssl_dcv_get_domain_emails` | `POST /tools/domain/emails` (read-only lookup; `domain`) |
| 20 | `gogetssl_csr_decode` | `POST /tools/csr/decode` (no auth key sent; private keys refused) |

The whole catalog is one table in [`src/tools/catalog.ts`](src/tools/catalog.ts).

**Expiry tracking per client.** GoGetSSL has one reseller account per MSP and no per-client scoping. `gogetssl_orders_list` returns every order's `valid_till` and `common_name`; group by `common_name` (the client's domain) to see certificates per client. `gogetssl_orders_get_statuses` gives the expiry date of a batch of active orders.

**Not exposed, on purpose.** Ordering (`add_ssl_order`, renew, SAN add-ons, LEI create/renew, free-EV claim) spends prepaid balance; cancel and reissue change live certificates; the `change_*` validation methods could redirect a client's domain validation; `resend_validation_email` and `recheck-caa` are GETs with side effects; `csr/generate` returns a private key. Per WYREAI-571 these belong behind Conduit's write controls, in a separate change.

**Pagination.** Only `gogetssl_orders_list_ssl` is paginated by the vendor. It takes `limit` (capped at 1000) and `offset` and returns the vendor's `limit`, `offset`, and `count` unchanged. The server never pages automatically.

**Large responses.** When a response is larger than `GOGETSSL_MAX_RESPONSE_CHARS`, items are dropped from the end of its one list (a top-level array is wrapped as `items`), every other field is kept, and the response adds `truncated: true`, `returned_items`, `total_items`, and a `truncation_hint`. Narrow the request with `status`, `limit`/`offset`, or a shorter date range to see the rest.

**Order detail.** `gogetssl_orders_get_status` removes the personal admin/tech contact fields (names, emails, phones, addresses, titles). Organization names, approver emails, SANs, validation state, and the public certificate material (`csr_code`, `crt_code`, `ca_code`) are kept.

**Errors.** GoGetSSL reports errors as `{"error": true, "message", "description"}`, sometimes with HTTP 200, and `decodeCSR` as `{"success": false}`. Both become tool errors (`isError: true`) with the HTTP status, message, and description. GoGetSSL sends no request ID; an `x-request-id` header is passed through if a proxy adds one.

## Authentication

GoGetSSL uses a two-step login. The server sends `POST /api/auth` with `user` (the client-area username) and `pass` (the API password from Client area > Reseller Modules > API settings, not the account password), receives a session `key`, and sends it as `?auth_key=` on every later call. GoGetSSL has no header or Bearer option.

- Keys are cached in memory only, keyed by a SHA-256 of the credentials, for 12 hours (the vendor key lasts 365 days). Concurrent first calls share one login.
- If GoGetSSL rejects a key, the server logs in again and retries the call once; a second rejection is returned as an error.
- The API password and auth key are redacted from tool output, errors, and logs, by exact value and wherever they appear as `auth_key=` or `pass=`.

| Mode | Where the login comes from |
| --- | --- |
| stdio | `GOGETSSL_USERNAME` and `GOGETSSL_API_PASSWORD` |
| HTTP, `AUTH_MODE=env` | The same env vars (startup refuses if either is missing) |
| HTTP, `AUTH_MODE=gateway` (container default) | The `X-GoGetSSL-Username` and `X-GoGetSSL-Api-Password` headers on each request, **only**. Both are required (401 otherwise). The environment is never read, and the process stays locked to gateway mode once started. |

Every upstream request sends `accept: application/json` and `user-agent: gogetssl-mcp/<version>`; POSTs add `content-type: application/x-www-form-urlencoded`.

## Tool tiers

All tools are tier `read`, and `read` is the default (`GOGETSSL_TOOL_TIERS=read`). Conduit's `X-Conduit-Tool-Tiers` header can only narrow the set, and a present-but-empty (or non-`read`) header exposes zero tools.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `GOGETSSL_USERNAME` | unset | Reseller username for stdio and `AUTH_MODE=env`. Ignored in gateway mode. |
| `GOGETSSL_API_PASSWORD` | unset | API password for stdio and `AUTH_MODE=env`. Ignored in gateway mode. |
| `GOGETSSL_TOOL_TIERS` | `read` | Comma-separated tiers. Only `read` is valid. |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http`. The image sets `http`. |
| `AUTH_MODE` | `env` | `env` or `gateway`. The image sets `gateway`. |
| `MCP_HTTP_HOST` | `127.0.0.1` | HTTP bind address. The image sets `0.0.0.0`. |
| `MCP_HTTP_PORT` | `8080` | HTTP port. |
| `MCP_ALLOWED_HOSTS` | unset | Optional `Host` header allowlist for `/mcp`. |
| `CONDUIT_S2S_SECRET` | unset | Required for HTTP. 32+ characters, not a placeholder (`openssl rand -hex 32`). Never logged. |
| `MCP_ALLOW_INSECURE_DEV` | unset | `1` = local development without S2S; binds 127.0.0.1 only. |
| `GOGETSSL_REQUEST_TIMEOUT_MS` | `30000` | Upstream request timeout (max 120000). |
| `GOGETSSL_MAX_RESPONSE_CHARS` | `60000` | Tool output cap (redacted first, then measured). |
| `GOGETSSL_MAX_UPSTREAM_BYTES` | `4194304` (4 MiB) | Upstream body cap, enforced while streaming (max 128 MiB). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. Logs go to stderr and are redacted. |

See [`.env.example`](.env.example).

## Running

### stdio

```bash
npm ci --ignore-scripts && npm run build
GOGETSSL_USERNAME=... GOGETSSL_API_PASSWORD=... node dist/index.js
```

### HTTP behind the Conduit gateway

```bash
export CONDUIT_S2S_SECRET="$(openssl rand -hex 32)"
docker compose up --build
```

`GET /health` is unauthenticated liveness only and reads no credentials. `POST /mcp` requires a valid `X-Gateway-S2S` header and, in gateway mode, both `X-GoGetSSL-*` headers.

## Security

- Fixed upstream host; no base-URL override exists, and the built URL is checked to stay on `https://my.gogetssl.com` at exactly `/api<path>`.
- Redirects are never followed; any 3xx is an error, including on `/auth`.
- Path IDs are validated (no empty, `.`, `..`, `/`, `\`, encoded separators, or control characters) and percent-encoded. Enums, dates, domains, and order-ID lists are validated before any request.
- `gogetssl_csr_decode` refuses any input containing `PRIVATE KEY`, so a private key never reaches GoGetSSL or a transcript through this server.
- HTTP fails closed without a real `CONDUIT_S2S_SECRET`; S2S verification is the fleet's shared `s2s-verify.ts`.
- Only arguments declared in a tool's schema reach the handler.
- GoGetSSL has no read-only API key or scopes; the login grants full account control. Read-only behaviour is enforced here by exposing only the endpoints above.
- No sandbox is documented, so integration testing needs a live reseller account and read-only calls. Whether GoGetSSL supports an API IP allowlist is unconfirmed; if it does, the sidecar's egress IP must be on it.

## Development

```bash
npm ci --ignore-scripts
npm run build
npm test
npm run lint
npm run lint:destructive
npm run typecheck
npm run smoke
```

Tests mock `fetch`; nothing calls a GoGetSSL host. `npm run smoke` starts the built stdio server and checks the 20-tool read-only surface and input refusals without any network call.

## Verifying the image

Release images on `ghcr.io/wyre-ai/gogetssl-mcp` are signed with
[cosign](https://docs.sigstore.dev/cosign/overview/) keyless signing (Sigstore,
GitHub OIDC) by the shared
[release workflow](https://github.com/WYRE-AI/reusable-workflows#verifying-the-image).
Releases published before signing was turned on are not signed.

**cosign v3 or later is required.** Images are signed with cosign v3, which uses
the new Sigstore bundle format; cosign v2 does not find the signature.

Resolve the tag to a digest, then verify the digest:

```bash
IMAGE=ghcr.io/wyre-ai/gogetssl-mcp
DIGEST=$(docker buildx imagetools inspect "$IMAGE:latest" --format '{{json .Manifest.Digest}}' | tr -d '"')

cosign verify "$IMAGE@$DIGEST" \
  --certificate-identity-regexp '^https://github\.com/WYRE-AI/reusable-workflows/\.github/workflows/mcp-server-release\.yml@.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-github-workflow-repository WYRE-AI/gogetssl-mcp \
  --certificate-github-workflow-ref refs/heads/main \
  --certificate-github-workflow-trigger push
```

Deploy by the `@sha256:...` digest, not a tag. Each release's workflow summary
prints the digest and this command with the values filled in.

## License

[Apache-2.0](LICENSE)

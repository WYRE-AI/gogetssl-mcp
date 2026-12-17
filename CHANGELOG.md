# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Released versions are appended by semantic-release from Conventional Commits.

## [Unreleased]

### Fixed

- An unparseable HTTP request target (e.g. `//h:99999/`) now gets a 400 response. It used to cause an unhandled promise rejection, which ends the process before the Host and S2S checks run. Any other error thrown while handling a request is now logged and answered with a 500 instead of becoming an unhandled rejection.

### Added

- Read-only MCP server for the GoGetSSL reseller API v1 (WYREAI-571): stdio and stateless streamable HTTP (Conduit gateway) transports.
- 20 read-tier tools, one per documented read endpoint: account details, balance and active-order count; order list with expiry dates, paged SSL order list, order detail, bulk order statuses, unpaid orders, order invoice; invoices (all, unpaid, by period, one); products (catalog, SSL products, prices, one product); LEI order status; DCV approver emails; CSR decode.
- Two-step login: `POST /api/auth` exchanges the username and API password for an `auth_key`, cached in memory for 12 hours per credential hash. A rejected key triggers one re-login and one retry.
- `gogetssl_orders_list_ssl` passes `limit` (capped at 1000) and `offset` through and returns the vendor's `limit`, `offset`, and `count` unchanged; no automatic paging.
- Vendor errors (`{error: true}`, including those sent with HTTP 200, and `{success: false}`) surface as tool errors with HTTP status, message, and description.
- Oversized list responses drop items from the end of their one list, keep every other field, and add `truncated`, `returned_items`, `total_items`, and a `truncation_hint`.

### Security


- Bump vite to 7.3.8 (via lockfile refresh) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).
- Fixed upstream host `https://my.gogetssl.com/api`; no base-URL setting, header, or field exists. The built URL is checked to stay on that origin and path.
- No ordering, renewal, reissue, cancel, validation-change, resend, CAA recheck, or CSR-generation method is exposed.
- Path IDs are validated (no empty, `.`, `..`, `/`, `\`, encoded separators, or control characters) and percent-encoded. Redirects are never followed.
- Gateway mode (`AUTH_MODE=gateway`) reads credentials only from `X-GoGetSSL-Username` and `X-GoGetSSL-Api-Password` and never from the environment; the process is locked to gateway mode once the HTTP server starts.
- The API password and auth key are redacted from tool output, errors, and logs (exact match for the values in scope and in env, plus `auth_key=`/`pass=` by shape).
- `gogetssl_orders_get_status` drops personal admin/tech contact fields. `gogetssl_csr_decode` refuses input containing a private key.
- HTTP preserves the fleet contract: `X-Gateway-S2S` verification, fail-closed `CONDUIT_S2S_SECRET` (32+ characters, no placeholders), `X-Conduit-Tool-Tiers` can only narrow the tool set (empty header = zero tools), 1 MiB request cap, 4 MiB upstream cap.

### Changed

- Release images are now signed with cosign keyless signing (Sigstore, GitHub OIDC), by digest. The release workflow pin moves to `WYRE-AI/reusable-workflows@4c8ca03`, and the caller grants `actions: read` where it was missing. See "Verifying the image" in the README.


# Viate

Gateway for OpenAI-shaped `/v1` traffic. Provider capabilities come from plugins loaded in the server process. The CLI and the admin UI share one installer.

## Requirements

- Node.js `>=24`
- pnpm `12.16.1`

## Local

```bash
pnpm install
pnpm dev
pnpm dev:web
```

`pnpm dev` is the API. It listens on `0.0.0.0:4317`. There is no default administrator; see [Administrator access](#administrator-access) for setup.

`pnpm dev:web` is the Vite admin on port `5173`, base `/admin/`. It proxies `/api`, `/health`, `/oauth`, and `/.well-known` to `127.0.0.1:4317`. `/` redirects to `/portal`.

The API serves the admin and portal UI only when a built `index.html` is available. `pnpm dev` does not build that UI. After `pnpm build`, the server finds `apps/web/dist` on its own. Set `VIATE_ADMIN_UI_DIST` to point elsewhere.

```bash
pnpm build
pnpm start
pnpm typecheck
pnpm test
```

`pnpm start` runs the built server (`node apps/server/dist/main.js` via the workspace script).

## Docker

`compose.yaml` sets `image: ghcr.io/viateai/viate:latest` and still builds the local `Dockerfile`.

```bash
docker compose up -d --build
```

`docker compose up -d --build` builds locally and tags `ghcr.io/viateai/viate:latest`. Use `.env.example` as the deployment environment template. To enable management, follow [Administrator access](#administrator-access) against the initialized container.

A published gateway release (`v*`) builds `ghcr.io/viateai/viate:latest` and `ghcr.io/viateai/viate:<release tag>` from that tag. An SDK release (`sdk-v*`) publishes `@viateai/sdk` and does not build the image. `workflow_dispatch` pushes only `ghcr.io/viateai/viate:sha-<full commit sha>` and does not move `:latest`.

To run the published image without a local build:

```bash
docker compose pull && docker compose up -d
```

The image listens on `0.0.0.0:4317`, sets `VIATE_DATA_DIR=/data` and `VIATE_ADMIN_UI_DIST=/app/web`, and publishes `4317`. State is the `viate-data` volume mounted at `/data`. `viate` is on `PATH` inside the image.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `4317` | Bind port. Integer from 1 to 65535 |
| `VIATE_DATA_DIR` | `~/.viate` | State root. Docker uses `/data` |
| `VIATE_ADMIN_UI_DIST` | built UI, if found | Directory that contains admin `index.html` |
| `VIATE_PNPM` | `pnpm` | pnpm binary the installer spawns |
| `VIATE_TRUST_PROXY` | `loopback,uniquelocal` | Addresses allowed to set `X-Forwarded-For`. `false` ignores it. `true` trusts every hop |
| `VIATE_USER_MAX_INFLIGHT` | `20` | Per-user cap on requests in flight. At the cap: 429 `too many requests in flight`. Insufficient balance stays 402 |
| `VIATE_CONNECTION_MAX_INFLIGHT` | `8` | Per published connection, shared by every user. A full connection is skipped. When every candidate is full: 429 `too many requests in flight`, with no upstream call. The slot stays held until that response body is cancelled or read. Restart clears both in-flight counts |
| `VIATE_LOG_PAYLOADS` | off | Store prompt and response bodies with the request log |
| `VIATE_REQUEST_LOG_RETENTION_DAYS` | `7` | Days to keep request log entries (metadata) |
| `VIATE_REQUEST_LOG_PAYLOAD_RETENTION_DAYS` | Same as `VIATE_REQUEST_LOG_RETENTION_DAYS` | Days to keep stored prompt and response bodies; set both values to control them independently |
| `VIATE_PUBLIC_URL` | unset | Issuer for OAuth and OpenID discovery, and the `iss` claim of an `id_token`. No path, query, or fragment. When unset, the issuer is `X-Forwarded-Proto` (or the request protocol) plus `Host` |
| `VIATE_EPAY_ENDPOINT` | unset | EPay-compatible gateway base URL. Unset disables top-up |
| `VIATE_EPAY_PID` | unset | Merchant id |
| `VIATE_EPAY_KEY` | unset | Merchant key. Server only. Never returned by the API |
| `VIATE_EPAY_PUBLIC_BASE` | unset | Public site origin used to build the notify and return URLs |
| `VIATE_EPAY_TYPE` | unset | Gateway payment type, such as the value that gateway uses for USDT. Not assumed |
| `VIATE_EPAY_CURRENCY` | unset | Quote currency echoed back in `param`, such as `USDT` |
| `VIATE_EPAY_QUOTE_PER_USD` | unset | Quote-currency units charged per 1 USD |
| `VIATE_EPAY_USD_AMOUNTS` | unset | Comma-separated USD amounts the customer may buy |
| `VIATE_EPAY_PAY_HOSTS` | endpoint host | Extra checkout hosts allowed for the payment redirect |
| `VIATE_EPAY_DEVICE` | `jump` | EPay `device` value |
| `VIATE_EPAY_ORDER_TTL_SECONDS` | `1800` | When a pending order is shown as expired. A valid notify can still credit it |
| `VIATE_EPAY_TIMEOUT_MS` | `10000` | Gateway request timeout |

EPay top-up is documented in `docs/payments.md`. Leaving every `VIATE_EPAY_*` variable unset turns the feature off. A partial set stays off and names the missing variables. The customer return page is not proof of payment.

## HTTP

`GET /health` is always registered and returns `{ "status": "ok" }`.

`GET /`, `GET /portal`, and `GET /admin` are registered only when a built admin `index.html` is loaded. Then `GET /` is a 302 to `/portal`; `/admin` serves the UI only to an authorized session and otherwise redirects to login. Without that UI, `GET /` is not a 302. `/api/portal` is the customer API and works without any administrator grants. `/api/admin` is the operator API.

`/v1` routes:

| Method | Path |
| --- | --- |
| `POST` | `/v1/chat/completions` |
| `GET` | `/v1/models` |
| `POST` | `/v1/embeddings` |
| `POST` | `/v1/responses` |
| `POST` | `/v1/responses/compact` |
| `POST` | `/v1/images/generations` |
| `POST` | `/v1/images/edits` |
| `POST` | `/v1/audio/transcriptions` |
| `POST` | `/v1/audio/speech` |
| `POST` | `/v1/videos/generations` |
| `POST` | `/v1/videos/edits` |
| `POST` | `/v1/videos/extensions` |
| `GET` | `/v1/videos/:requestId` |
| `GET` | `/v1/user/balance` |

Google Interactions native routes:

| Method | Path |
| --- | --- |
| `POST` | `/v1beta/interactions` |
| `POST` | `/v1beta/interactions:createPerUserQuota` |

`GET /v1/user/balance` returns the key owner's spendable USD balance as `balanceUsd`, for example `{ "balanceUsd": "10.50" }`. It does not start a request or charge.

OAuth and OpenID Connect endpoints:

| Method | Path |
| --- | --- |
| `GET` | `/.well-known/oauth-authorization-server` |
| `GET` | `/.well-known/openid-configuration` |
| `GET` | `/oauth/jwks` |
| `GET` | `/oauth/authorize` |
| `POST` | `/oauth/login` |
| `POST` | `/oauth/token` |
| `GET` | `/oauth/userinfo` |
| `POST` | `/oauth/revoke` |
| `GET` | `/oauth/client-info` |

The first start writes an ES256 private key to `$VIATE_DATA_DIR/oidc-signing.key` as PKCS#8 PEM, mode `0600`. The `kid` is the RFC 7638 SHA-256 thumbprint of the public JWK. This version does not rotate keys. `GET /oauth/jwks` returns `{ "keys": [ ... ] }`. Additional PEM blocks in that file are published after the first key. Signing uses the first key only. The API does not return the private key.

`GET /.well-known/openid-configuration` repeats the authorization-server metadata and adds `jwks_uri`, `subject_types_supported` (`public`), `id_token_signing_alg_values_supported` (`ES256`), and `claims_supported`. Its `scopes_supported` list is `openid`, `email`, `profile`, and the service scopes. `GET /.well-known/oauth-authorization-server` stays as it was: the only user scope it advertises is `profile`.

`GET /oauth/authorize` is an authorization-code request with PKCE S256. `scope` is a space-separated list of `openid`, `email`, and `profile`. Omitted or empty means `profile`. Any other scope is `invalid_scope`. An optional `nonce` is stored with the code and later copied into `id_token`. It must be 1 to 512 characters and must not contain control characters. An unknown `client_id` or a `redirect_uri` that is not an exact registered URI returns 400 and does not redirect. A client that is not first-party returns 400 `consent not supported`. Other parameter errors redirect to `redirect_uri` with `error` and `state`. Without an active `viate_oauth` session, the response redirects to `/portal/oauth-login?return=` set to the encoded authorize path and query. A successful login then redirects to `redirect_uri` with `code` and `state`. Codes expire after 60 seconds. Replaying a code revokes the token family issued from it.

`POST /oauth/login` accepts `{ "email", "password" }` and the same origin check and per-address-and-email limit as portal login. The response is `{ "ok": true, "redirect" }`. `redirect` is the `return` query value when it is a path beginning with `/oauth/authorize?`; every other value becomes `/portal`. The login page posts that `return` value and navigates to `redirect`.

`POST /oauth/token` accepts `application/x-www-form-urlencoded` and `client_secret_basic` or `client_secret_post`. Grants are `authorization_code`, `refresh_token`, and `client_credentials`. Access tokens last one hour (`vat_`). Refresh tokens last 30 days (`vrt_`) and rotate; replaying a rotated refresh token revokes its family. Client-credentials tokens have no user and no refresh token. `scope` must be a subset of the client's registered service scopes; omitted means all of them. Responses set `Cache-Control: no-store`. Token errors use `{ "error", "error_description" }`. When the granted scope includes `openid`, an `authorization_code` response also includes `id_token`. Refresh and client-credentials responses do not. `id_token` is an ES256 JWT that expires 10 minutes after `iat`. Its claims are `iss`, `sub` (the viate user id), `aud` (the client id), `exp`, `iat`, `auth_time` (seconds since the OAuth login), and `nonce` when the authorize request sent one. Scope `email` adds `email` and `email_verified`. Scope `profile` adds `name`. Viate has no email verification flow, so `email_verified` is always `false`.

`GET /oauth/userinfo` requires a user access token. A token whose scope does not include `openid` returns `{ "sub", "email", "name", "status" }`, and also `email_verified: false` when that scope includes `email`. A token whose scope includes `openid` returns `sub`, `status`, and the claims for the granted scopes: `email` and `email_verified` (`false`) for `email`, and `name` for `profile`. An invalid token is 401 `invalid_token`. A token for a user who is not `active` is 403 `user_inactive`. `POST /oauth/revoke` requires client authentication. Revoking a refresh token revokes its family. A missing token is 400; an unknown token is still 200.

`GET /oauth/client-info?client_id=` returns `{ "name" }` for the OAuth login page. It does not return secrets, redirect URIs, or scopes.

Service endpoints authenticate with `Authorization: Bearer` and a client-credentials access token. Portal and admin cookies are not accepted. A bad token is 401 `invalid token`. A token missing the route scope is 403 `insufficient scope`. Errors use `{ "error": { "message", "type": "viate_error" } }`.

| Method | Path | Scope |
| --- | --- | --- |
| `GET` | `/api/service/users?cursor=&limit=` | `users:read` |
| `GET` | `/api/service/users/:id` | `users:read` |
| `GET` | `/api/service/channels` | `channels:read` |
| `GET` | `/api/service/users/:id/channels` | `channels:read` |
| `POST` | `/api/service/users/:id/keys` | `keys:write` |
| `GET` | `/api/service/keys?kind=bot` | `keys:write` |
| `DELETE` | `/api/service/keys/:id` | `keys:write` |
| `GET` | `/api/service/usage?keyIds=&from=&to=&granularity=` | `usage:read` |

`GET /api/service/users` returns `{ "users": [{ "id", "email", "name", "status", "createdAt" }], "nextCursor" }`. `limit` defaults to 50 and must be from 1 to 200. `cursor` and `nextCursor` are opaque. User order is `createdAt` descending, then id descending. `GET /api/service/channels` and the per-user channel route return `{ "channels": [{ "id", "name" }] }`. The per-user route uses the same channel grants as `/api/portal/channels`.

`POST /api/service/users/:id/keys` body is `{ "name", "channelId", "kind": "bot", "externalRef" }`. The user must be active and the channel must be granted. The plaintext `key` is returned once. `GET /api/service/keys?kind=bot` lists keys issued by the current client and does not return the secret. Omit `kind` to list every key that client issued. `DELETE` returns 404 for a key issued by another client.

`GET /api/service/usage` takes a comma-separated `keyIds` list of at most 200 ids, ISO `from` and `to` instants, and `granularity` of `hour` or `day`. `to` must be after `from`, and the span cannot exceed 7 days. The window is half-open: `started_at >= from` and `started_at < to`. Keys that this client did not issue are ignored. Each bucket is `{ "keyId", "bucket", "requests", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd" }`. Counts come from `request_logs`. `costUsd` is the sum of ledger charges for those requests (`-delta`), formatted like other USD strings. Hours and days are UTC. Empty ranges, including anything older than request-log retention, return `{ "buckets": [] }`.

Admin OAuth client routes use the admin session, same-origin check, and CSRF header:

| Method | Path |
| --- | --- |
| `GET` | `/api/admin/oauth-clients` |
| `POST` | `/api/admin/oauth-clients` |
| `PATCH` | `/api/admin/oauth-clients/:id` |
| `POST` | `/api/admin/oauth-clients/:id/rotate-secret` |
| `DELETE` | `/api/admin/oauth-clients/:id` |

Create and rotate return the plaintext secret once. Fields are `name`, `redirectUris` (also accepted as `redirect_uris`), `scopes`, and `allowHttpRedirects` (also `allow_http_redirects`). Registered scopes are `users:read`, `channels:read`, `keys:write`, and `usage:read`. Redirect URIs must be `https`, or `http` on `localhost`, `127.0.0.1`, or `[::1]` with any port, unless `allowHttpRedirects` is true. Fragments are rejected. Delete revokes that client's tokens and codes. It does not delete keys that client issued; their owner is cleared so the portal can revoke them. The admin page is `/admin/oauth-clients`.

A provider method that is not implemented returns 404 `capability not supported`.

Streaming `POST /v1/chat/completions` is forwarded with `stream_options.include_usage` set, so a completed stream can be billed. Other fields already in `stream_options` are kept.

Admission reserves estimated input (UTF-8 bytes of extractable request text, divided by 4 and rounded up), an output allowance (the first positive `max_completion_tokens`, `max_tokens`, `max_output_tokens`, or `generation_config.max_output_tokens`, capped at 4096, otherwise 256), and the per-request price, multiplied by the channel ratio. That reserve is not spendable. Settlement uses usage from the plugin parser or, when the plugin set none, the host OpenAI chat, OpenAI responses, Anthropic, and Google Interactions parsers, in that order. A completed response or a client abort with no parsed usage is charged from the text estimate. Unused reserve is returned. Cost above the reserve can make the balance negative. No parsed usage and no extractable text means no token charge. A restart returns unsettled reserves and clears in-flight counts.

Video is an xAI-shaped async job, not OpenAI Sora. Submit on the three `POST` routes. A JSON success body with `request_id` is stored with the connection that served it. `GET /v1/videos/:requestId` polls that same connection with `{ "request_id": "<id>" }`.

Advertised endpoint types label `GET /v1/models`. They do not close request routes. Known types are `openai`, `openai-response`, `openai-embedding`, `openai-image`, `openai-audio`, `openai-video`, and `google-interactions`. When no explicit override is saved for a provider, defaults are derived dynamically from the loaded plugin's implemented capabilities in two layers: general chat/reasoning protocols (`chatCompletions` → `openai`, `responses` → `openai-response`, `interactions` → `google-interactions`) take precedence so mixed providers do not attach embedding or multimedia tags to synced chat models, and pure embedding or multimedia plugins fall back to `openai-embedding`, `openai-image`, `openai-audio`, or `openai-video` only when none of those three are implemented. Unloaded plugins and plugins with no mappable capability advertise `[]`. Explicit overrides saved via `PUT /api/admin/providers/<providerId>/advertised-endpoints` (including `[]`) win across plugin updates and hot reloads; `DELETE` on the same path clears the override back to automatic derivation. Per-model overrides for both custom and synced connection models can be saved via `PUT /api/admin/connections/<id>/models/<modelId>/endpoints` and survive connection resync; `DELETE` on the same path clears a synced model override back to the inherited provider default.

Each `GET /v1/models` entry includes `input_modalities`, a non-empty list in canonical order containing `text` and optionally `image`. The field is additive. Plugins can report modalities with `modelList` / `toModelList` in `@viateai/sdk`; `toModelList` reads upstream `input_modalities`, `architecture.input_modalities`, and `modalities.input`. Models without a declaration are listed as `["text"]`, and aliases inherit their target model's capabilities. `GET /api/admin/published-models` returns `inputModalities` and `inputModalitiesOverridden` per model. `PUT /api/admin/published-models/<modelId>/input-modalities` with `{ "inputModalities": [...] }` stores an override that survives connection resync, and `DELETE` on the same path clears it back to the plugin declaration or `["text"]`. Custom connection models accept `inputModalities` on `POST /api/admin/connections/<id>/models`. `GET /api/portal/channels` returns `inputModalities` on each model.

A channel allows every published model (`all`) or an explicit list of `{ providerId, upstreamId?, modelId }` bindings (`models`). Plugins that relay to multiple distinct upstreams can implement the optional `resolveUpstream` capability in `@viateai/sdk` to classify each connection into a stable upstream identity within that plugin's namespace (connections sharing an upstream identity form one multi-account pool, while unresolved connections fail closed for `models` channels without falling back to the whole plugin); upstream hostnames and private connection metadata stay admin-only and are never exposed in customer catalogs, aliases, error messages, or request logs. When multiple providers or upstreams serve the same model or alias, a `models` channel selects sources per external model name (one or more sources per model). Clients still request the external model name; catalogs (`GET /v1/models`, portal channels, and playground), explicit `provider/model` pins, sticky/LKGP selection, and failover retries are all restricted to the sources bound for that specific model. On upgrade from legacy model-id-only channels or coarse `providerId + modelId` bindings (including staged upgrades when a plugin gains `resolveUpstream` via restart or hot reload), each saved entry is atomically expanded once to its registered sources (including temporarily inactive, disabled, or needs-reauth connections, without activating them), while entries with no resolvable registered source are preserved as non-authorizing `unmatchedModelIds` so admins can see and remove them. A `models` list does not grow when later providers, upstreams, or models are published. Model ids, provider ids, and upstream ids may contain ordinary spaces; tabs, newlines, other control characters, and ids longer than 200 characters are rejected by channel rules and manual price overrides.

A model alias maps one exact client `model` string onto another. `GET /api/admin/model-aliases` lists `{ alias, target, createdAt, updatedAt }`. `PUT /api/admin/model-aliases?alias=<alias>` with `{ "target" }` creates or replaces one, and `DELETE /api/admin/model-aliases?alias=<alias>` removes it. Encode the alias as a query value (for example, with `URLSearchParams`). Both strings are trimmed, must be non-empty, and must differ. The target cannot itself be an alias, and the alias cannot be another alias's target, so a request resolves once. The target does not have to be published when saved. Resolution trims the client model for matching, happens before `provider/model` pin parsing, and wins over a published model of the same name. An alias whose target has a published member is itself published: `GET /v1/models`, portal channel catalogs, and the admin channel model list show the alias with the target's endpoint types, maximum context length, and provider (`viate` when the target spans providers), without the target's display name or `children`. While an alias exists, any published model with the same name is hidden even if the alias target is unpublished. Member selection, the LKGP key, and the upstream `model` use the target. Channel checks and prices use the alias's own name, so the alias needs its own channel rule and price. On a match, request logs keep the original client string, including surrounding whitespace, in `request_model`. Unmatched requests retain the existing trimmed log value. The response `model` is not rewritten. A target with no published member is 404 `unknown model: <alias>`.

## Authentication

`/v1` accepts `Authorization: Bearer <key>` or `x-api-key`. Google Interactions routes (`/v1beta/interactions` and `/v1beta/interactions:createPerUserQuota`) additionally accept `x-goog-api-key`. Web sessions do not authenticate `/v1` or Interactions routes, or change the Key's owner. A missing key, an unknown key, or a data directory with no client keys returns 401 `invalid api key`.

`GET /api/portal/playground/models?keyId=` and `POST /api/portal/playground/chat/completions` use the portal session, same-origin check, and `X-Viate-Csrf` on the post. `keyId` must belong to the signed-in user; any other id is 404 `api key not found`. The chat route drops every field except `model` and `messages`, forces `stream: false`, and runs that body through the same `/v1/chat/completions` dispatch, including channel rules, prices, admission, settlement, and request logs. On `/portal/playground`, a successful response clears only the unedited submitted draft; failed responses and edits made while waiting leave the message field intact.

Customers create client keys at `/portal` (`POST /api/portal/keys`). A first-party OAuth client with `keys:write` can issue a `bot` key through `POST /api/service/users/:id/keys`. Admin can list and delete keys. It does not issue them.

The admin console opens resource pages in view mode. Use the relevant create or edit action to open a form for that operation. A save notice applies to the operation just completed, not to the next form. If prices were saved but the list could not be reloaded, use **Refresh view** rather than submitting again. In the customer portal, browsing available channels does not create a key. Select **Create API key** to issue one and copy its full value before closing the receipt; the list shows only its prefix.

`/portal` and `/admin` use `/login` and the same customer email/password endpoint, `POST /api/auth/login`. `GET /api/auth/session` returns the customer, whether the account currently has administrator access (`canAdmin`), and the session's CSRF token. `POST /api/auth/logout` revokes the shared Web session. A granted customer can switch between their own Portal and Admin without signing in again. The server independently checks the current account status and grant on every protected management request. Login and customer create/update operations do not write grants. There is no public registration.

When management is disabled, registered management APIs return 503 and management pages do not serve the console:

```json
{ "error": { "message": "admin management is disabled", "type": "viate_error" } }
```

Admin and portal mutations and Web logout need a same-origin request and an `X-Viate-Csrf` header for the current session. Login needs a same-origin request and is rate-limited per client address and email. The check compares `Origin` to `X-Forwarded-Proto` (or the request protocol) plus `Host`. A public HTTPS proxy must forward `Host`, `X-Forwarded-Proto`, and `X-Forwarded-For`. `VIATE_TRUST_PROXY` defaults to `loopback,uniquelocal`, so a proxy on localhost or a private address can set the client IP and a public client cannot. A hop count is rejected: this Fastify version does not honor one. Set the value to the proxy's address when that proxy connects from a public IP, or `false` when nothing sits in front.

Provider OAuth redirects use the pending transaction state, not the Web session cookie. Completing a pending Provider OAuth flow (redirect, manual exchange, or polling) can save connection credentials only if the initiating account is still active, granted administrator access, and using the same password version. Other administrators' grants do not authorize the transaction.

Every client key belongs to a user. Portal keys are issued with `POST /api/portal/keys`. Customers can optionally set a cumulative USD budget (`budgetLimitUsd`, positive decimal with up to 9 decimal places) when creating a key, or update/remove it on their own ordinary client keys via `PATCH /api/portal/keys/:id` with `{ "budgetLimitUsd": "<usd>" | null }` (same-origin + `X-Viate-Csrf`, never writable via `/v1` API key credentials; `404` for unknown or other users' keys, `403` for managed or bot keys). Keys are unlimited by default and share the user's account balance; setting or removing a budget does not move funds, change the key secret, or reset spending. Spend tracking begins when a key first receives a limit (in-flight requests admitted earlier are not retroactively counted) and continues accumulating actual usage charges even while the limit is temporarily removed or request logs are pruned. Admission checks `available = max(0, budgetLimit - spent - reserved)` atomically alongside user admission (user active/concurrency `429` and account balance `402 insufficient balance` take precedence); when available budget is zero or cannot cover the request estimate, admission returns `402 insufficient api key budget` without calling upstream or holding funds. Accepted requests still settle at actual usage cost and may exceed the configured budget (not a hard mid-stream cutoff), after which subsequent billed calls on that key are blocked until the budget is raised or removed. Unsettled key reserves clear on restart while cumulative spend persists. Read-only routes (`GET /v1/models`, `GET /v1/user/balance`, `GET /v1/videos/:requestId`, and `GET /api/portal/playground/models`) do not consume key budget and remain available after exhaustion. Bot keys are issued with `POST /api/service/users/:id/keys`. A key whose `userId` is missing is rejected with 403 `api key is not bound to a user`. `GET /api/portal/keys` adds `kind` (`client` or `bot`), `managed` (`true` when an OAuth client owns the key), and budget fields (`budgetLimitUsd`, `budgetSpentUsd`, `budgetReservedUsd`, `budgetAvailableUsd`, `budgetTrackedSince`). `DELETE /api/portal/keys/:id` returns 403 `managed key` for those keys. The portal shows a bot label and hides delete until the owning client is removed. Disabling a user revokes that user's OAuth tokens. A key with no `channelId` is not denied. A denied channel, a model outside that channel's rule, or a missing price for a requested model rejects before admission. Price lookup and admission run for every accepted key. A user can have at most `VIATE_USER_MAX_INFLIGHT` requests in flight (default 20). Each published connection can have at most `VIATE_CONNECTION_MAX_INFLIGHT` requests in flight (default 8), shared by every user. A full connection is skipped for the next published connection. The user cap, or every candidate connection being full, returns 429 `too many requests in flight` and does not call upstream. A connection cap hit refunds that request's in-flight count and reserve. Insufficient balance still returns 402 `insufficient balance`. A connection slot stays held until that response body is cancelled or read to the end, including a retryable failure and a failure forwarded to the client. Both counts clear on restart.

### Administrator access

Only a deployment operator with access to the server's SQLite data directory can grant or revoke access. A grant is bound to the existing customer ID, not to an email or credential in the environment. The command checks the ID against an expected email and refuses to grant to disabled accounts. Verify the operator's authorization and their control of the target account **before** granting; the command does not establish either fact.

Run against the initialized data directory as the same OS user as the server. From the repository root, after building and starting the upgraded server:

```bash
export VIATE_DATA_DIR=/path/to/this/deployment/data
node apps/server/dist/admin-access.js list
node apps/server/dist/admin-access.js grant '<customer-id>' 'operator@example.com'
node apps/server/dist/admin-access.js revoke '<customer-id>' 'operator@example.com'
```

In Compose, replace `node apps/server/dist/admin-access.js` with `docker compose exec -T server node dist/admin-access.js`; it uses the container's `/data`, not the host directory. `list` reports customer IDs, emails, status and stored grants. Grants and revocations do not require a restart. Disabling an account blocks its Web access on both sides; a disabled account can still have a stored grant. Use `revoke` to remove that grant independently of account status. Admin Web access cannot reset a granted account's password: the owner can change it from their own Portal with their current password. For recovery, revoke the affected grant before another authorized administrator resets the customer password, then verify the owner's control of the new credentials before regranting. If prior control of the credentials cannot be verified before an initial grant, require a password change or reset first. Do not grant if ownership cannot be verified.

If the intended operator has no customer account, use the existing customer creation flow before upgrading or have a deployment operator create an ordinary account with `create-user <email> <name>`. This command takes the new customer's password from stdin, unchanged (8–200 characters, no CR or LF). It does not grant administrator access. For example, in Bash:

```bash
read -rs -p 'New customer password: ' customer_password
printf '\n'
printf '%s' "$customer_password" | node apps/server/dist/admin-access.js create-user 'operator@example.com' 'Operator'
unset customer_password
```

Have the customer verify their own Portal login and take control of the password before granting access. Never put passwords in arguments, environment settings, or deployment notes.

### Upgrade from separate portal and admin logins

1. Rehearse on an isolated copy of the old data directory. Before cutting over, back up the full data directory (Docker: the `viate-data` volume) with the old instance stopped. Retain the prior image/build and its config for rollback. Reuse the data directory, not a new volume. Verify that active customers sign in with their existing credentials and keep the same IDs, balances, keys and channel assignments; disabled customers stay blocked.
2. **If management was enabled:** Identify the intended operator from trusted deployment records and verify that the target customer has a working Portal login with credentials they control. Legacy data may contain a password set through an API that a browser password field cannot enter (CR/LF). If so, correct it through the old customer password reset flow before cutover, without changing the customer ID. Do not infer access from legacy configuration, email similarity, or which account was created first.
3. Start the new version and use `list` to confirm the active account and exact ID, then `grant` as above. If the target is missing, ambiguous or disabled, or authorization cannot be verified, stop: do not fall back to another account. Resolve the match/status or obtain explicit approval before granting. For an enabled deployment, do not mark the cutover complete until the same original account signs in once, visits its Portal and a protected Admin page, performs a planned management write, and returns to its own Portal. If you cannot complete those checks, keep the old version in use or roll back the cutover.
4. **If management was disabled and no new authorization exists:** Do not grant anyone. Verify that `/admin` does not serve the console, `GET /api/admin/users` returns 503, and ordinary Portal login still works.
5. Remove `VIATE_ADMIN_PASSWORD`, `VIATE_ADMIN_EMAIL`, and `VIATE_ADMIN_ACCOUNT_PASSWORD` from deployment configuration; the server ignores them. Old Web cookies do not authenticate the new server; users sign in again. The old password-only `/api/admin/login` endpoint is gone. `/v1` credentials and OAuth/OIDC login are unchanged.

## Cookies

`viate_web` is the shared Web session cookie. It is `HttpOnly`, `SameSite=Strict`, `Path=/`, and lasts up to 12 hours. HTTPS requests set `Secure`. Put a public deployment behind an HTTPS reverse proxy. Sessions are persisted in SQLite (`web_sessions`) with only HMAC-SHA256 token hashes stored on disk (never plaintext cookies), so active sessions and their CSRF tokens survive restarts and redeployments. Logging out revokes that session immediately; changing or resetting a password immediately invalidates all prior `viate_web` sessions for that account, including the session that submitted a password change; disabling an account blocks its sessions immediately and prevents them from reviving if the account is later re-enabled. Sign in again with the new credentials. Expired sessions are rejected on read and cleaned up automatically. Revoking only the admin grant does not end the owner's Portal session, and none of these operations change API Key ownership.

`viate_oauth` is a separate session used only to recognize a signed-in user at `GET /oauth/authorize`. It is `HttpOnly`, `SameSite=Lax`, `Path=/oauth`, and `Max-Age` is 12 hours. `Secure` is added only when the request is HTTPS, using the same `X-Forwarded-Proto` or protocol check as the same-origin comparison. The cookie is not sent to `/api/*` and does not authenticate those routes. It stays `Lax` so a cross-site visit to `/oauth/authorize` can include it; the Strict cookies above cannot.

## Plugins

Do not install plugins you do not trust. Plugins execute in-process as trusted code. Dependency installs (`pnpm install`, `add`, `update`, `remove`, `pack`) always run with `ignore-scripts=true` so third-party dependency lifecycle hooks never execute. That does not make an untrusted plugin safe.

Plugins can be installed from a Git repository URL, a tarball, a local directory, or an npm package:

- **Git repositories**: public HTTPS URLs (`https://github.com/owner/repo`, `https://gitlab.com/group/repo`, `https://bitbucket.org/owner/repo`, or any `http(s)://.../repo.git`), explicit Git protocols (`git+https://`, `git+http://`, `git+ssh://`, `git+file://`, `git://`, `ssh://`), hosting shorthands (`github:owner/repo`, `gitlab:group/repo`, `bitbucket:owner/repo`), SCP-style SSH (`git@host:owner/repo.git` on hosts with SSH keys), and local Git repositories. Append optional `#<ref>` (branch, tag, or commit SHA), `#path:<subdir>`, or `#<ref>&path:<subdir>`.
- **On-demand source builds**: if a Git repository already contains its `viate.entry` file, the installer packs and installs it without running any scripts. If `viate.entry` is missing (such as a TypeScript source repo without committed `dist/`), the installer installs build dependencies with `ignore-scripts=true` in a temporary directory, runs only the plugin's own build script (`build`, falling back to `prepack`, then `prepare`), verifies the entry file exists inside the package, packs it into the new generation's `.packed/` directory, and deletes the temporary directory.
- **Updates and credentials**: `update <name>` on a Git-installed plugin re-fetches the recorded branch (or default branch), rebuilds if needed, and hot-swaps even when `package.json` `version` did not change. One-time credentials embedded in an HTTPS URL are used only for that clone and are stripped from stored state, logs, and errors; Viate does not persist Git tokens or pass through `GH_TOKEN`/`GITHUB_TOKEN`/`GIT_TOKEN`/`GIT_ASKPASS`.

A plugin `package.json` needs `viate.entry` pointing to a relative file inside the package. Also set `viate.id`:

```json
{
  "name": "@example/your-plugin",
  "type": "module",
  "viate": {
    "id": "your-provider",
    "entry": "index.js"
  }
}
```

Install rejects a package with a missing or out-of-package `viate.entry` file. The entry must export `definePlugin({ id, register })` from `@viateai/sdk` as the default export, the named `plugin` export, or the module itself. `register` must call `ctx.registerProvider` once. The provider `id` must equal the plugin `id`. A duplicate plugin id fails to load. Log through `ctx.log`.

`@viateai/sdk` is the host SDK. The installer removes it from the plugin dependency set so pnpm does not install a second copy.

Providers can declare non-secret `connectionSettings` (`boolean` or `select`). Configure and save them separately for each connection in the admin console. The next request passes the selected connection's saved values as `ProviderConnection.settings`, including when routing retries another connection. Restoring defaults clears the stored values; unconfigured connections pass `{}` and the plugin applies its own defaults.

`add`, `update`, and `remove` commit a new immutable plugin generation and the running server switches to it in-process. No restart is needed and Web sessions stay valid. Requests already in flight finish on the previous generation; new requests immediately see the new one. A failed install leaves the committed generation and its traffic untouched, and a plugin that throws while loading is reported as an error without affecting the others.

The admin console applies a change before it answers. A CLI change on the same data directory is detected by the running server (file watch plus a 2s poll), and `kill -HUP <pid>` forces an immediate reload. `POST /api/admin/plugins/reload` does the same from the console; the plugin page shows an "Apply now" banner only when disk and memory differ.

Loading from a fresh directory per commit is deliberate: Node caches ES modules by resolved URL, so reusing one path would keep serving the previous entry and its relative submodules. The old generation's module cache is released on the next process restart, not on reload.

## CLI

Subcommands are `plugin list`, `plugin add <source>`, `plugin remove <name>`, and `plugin update <name>`. `--data-dir <path>` (or `--data-dir=<path>`) overrides the data directory for that invocation. `<source>` may be a Git repository URL/shorthand, a local path, a tarball, or an npm package. `<name>` is the installed package name and must not start with `-`.

From a checkout, `pnpm viate` runs the built CLI. Build once, then:

```bash
pnpm viate plugin list
pnpm viate plugin add <source>
pnpm viate plugin remove <name>
pnpm viate plugin update <name>
pnpm viate --data-dir <path> plugin list
```

A bare `--` before `plugin` is ignored. In the image, `viate` is on `PATH`: `viate plugin list`.

CLI changes apply to a running server without a restart. Use `SIGHUP` only when you want the reload to happen at a specific moment.

## Data

Default data directory is `~/.viate`. Docker uses `/data`.

- SQLite: `$VIATE_DATA_DIR/viate.sqlite`
- Connection secrets: AES-256-GCM, key file `$VIATE_DATA_DIR/credential.key`, mode `0600`
- Plugin install state: `$VIATE_DATA_DIR/plugins/` (`generations/`, `state.json`, lock)
- Request metadata: `request_logs` in SQLite, kept for `VIATE_REQUEST_LOG_RETENTION_DAYS` (default 7). `GET /api/service/usage` reads those rows, so a range outside the metadata retention window is empty.
- Prompt and response bodies: written to UTC-dated JSONL files under `$VIATE_DATA_DIR/request-logs/` only when `VIATE_LOG_PAYLOADS` is on (default off). Cleanup runs at startup and hourly, deleting whole files dated before the UTC cutoff day computed from `VIATE_REQUEST_LOG_PAYLOAD_RETENTION_DAYS`. If unset or blank, this setting follows the metadata retention. If a body expires first, its request entry is still available without the body. If the entry expires first, the body is no longer accessible through the request log API even if its file remains on disk.
- Web console sessions (`web_sessions`), OAuth clients, authorization codes, and tokens are in the same SQLite database. Only token hashes are stored. Expired Web sessions (and revoked sessions belonging to active accounts), OAuth codes, and OAuth tokens are deleted by the same cleanup pass as request logs. The separate `viate_oauth` authorization-prompt cookie remains in memory.

The admin connection list returns `hasCredentials`, not the secret.

## Layout

| Path | Package |
| --- | --- |
| `apps/server` | `@viateai/server` |
| `apps/web` | `@viateai/web` |
| `packages/sdk` | `@viateai/sdk` |
| `packages/plugin-manager` | `@viateai/plugin-manager` |
| `packages/cli` | `@viateai/cli` |

`@viateai/sdk` is published to npm on its own `sdk-v*` tags. `@viateai/server`, `@viateai/web`, `@viateai/plugin-manager`, and `@viateai/cli` are private and follow the gateway `v*` tag.

## License

MIT. See [LICENSE](LICENSE).

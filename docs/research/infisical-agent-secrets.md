# Research: injecting Infisical secrets into agent-run commands (bb plugin)

Researched 2026-11-20 from primary sources. Infisical source and docs are cited at pinned commits so the line links stay valid:

| Source | Ref |
|---|---|
| Infisical server and docs | [`Infisical/infisical@169c921`](https://github.com/Infisical/infisical/tree/169c921ac0b959f9ba84fc2d84ef439f647a8cbe) (2026-11-20). Latest release is v0.167.14 (2026-11-20). |
| Infisical CLI | [`Infisical/cli@bca3c30`](https://github.com/Infisical/cli/tree/bca3c305f3e7d4d7aba5064894a7f39e367bee44). Latest release is v0.45.13 (2026-11-19). |
| Node SDK | [`Infisical/node-sdk-v2@bb111cc`](https://github.com/Infisical/node-sdk-v2/tree/bb111ccb74c05ade551b1f49cb2417a48d66142e). The latest npm release is `@infisical/sdk@5.3.1`. |
| Doppler CLI | [`DopplerHQ/cli@4af248f`](https://github.com/DopplerHQ/cli/tree/4af248f8626b13da8fef4e307c6e2377d124a287) |
| GitHub Actions runner | [`actions/runner@7e211dc`](https://github.com/actions/runner/tree/7e211dc69c347b78fc398e630e74facb11a13235) |
| Codex | [`openai/codex@0bfb846`](https://github.com/openai/codex/tree/0bfb8467da6ace1d0628f36fcda905084d3e0e96) |
| Node docs | [`nodejs/node@17dab26` doc/api](https://github.com/nodejs/node/tree/17dab26e13744ce93c5fe748d8e3716f8efec58c/doc/api) |

Short link prefixes used below:

- `IF` = `https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/`
- `CLI` = `https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/`

---

## Recommendations

1. **Use plain REST over the global `fetch`. Don't use the SDK or the CLI.** The calls needed are one login, an optional renew, and one list call. The SDK adds AWS SDK dependencies and calls the deprecated v3 route. It also merges imports in the wrong order and has no cache. Shelling out to the CLI costs a process per run, and with user login the CLI writes an on-disk backup. Evidence: [§4](#4-client-options).
2. **Auth: one in-memory token cache per identity, with single-flight login.** The flow:
   - Log in lazily with `POST /api/v1/auth/universal-auth/login`.
   - Keep the token until about 80% of `expiresIn` has passed.
   - Re-login on expiry or on a 401. Re-login is simpler than renewing, because a renew hands back a *new* token and is capped by the max TTL.
   - Set the identity's token TTL to hours, not the 30-day default. Restrict the trusted IPs for both the client secret and the access token to the bb host's LAN address.
   - Leave the token number-of-uses limit at `0`. Every API request uses one up.

   Evidence: [§1](#1-universal-auth).
3. **Fetch with `GET /api/v4/secrets`.** Send `projectId`, `environment`, `secretPath`, `includeImports=true`, `expandSecretReferences=true` and `recursive=false`, one request per (identity, project, env, path).
   - There is no "fetch these N names" parameter. To select specific secrets, filter on the client or use `tagSlugs`.
   - Merge imports so that the **last import wins**, and the folder's own secrets beat any import. This is the CLI's order.
   - Merge across identities in an explicit, configured order, and fail closed when two identities define the same key.

   Evidence: [§2](#2-secrets-api).
4. **Cache by revalidating with the ETag, not with a blind TTL.**
   - Keep the last body and `ETag` per request key in memory, never on disk.
   - Send `If-None-Match` on each run. The server answers `304` from Redis without decrypting anything, after a single permission-fingerprint check.
   - To make repeat runs nearly free, optionally serve from memory with no request at all for a short window (≤5–10 s) during bursts.
   - Self-hosted Infisical applies **no HTTP rate limiting**, because the limiter only loads on Infisical Cloud. Polling the LAN server per run is therefore fine.

   Evidence: [§3](#3-performance-caching-change-detection).
5. **TLS:** bb's plugin host already runs Node with `--use-system-ca`. Trust the LAN CA in the macOS System keychain with "Always Trust" and `fetch` works with no code. Don't call `tls.setDefaultCACertificates`, because it changes trust for the whole process. If you need a per-host CA, use a scoped undici `Agent` with `connect.ca`. Plain HTTP on the LAN works but sends the client secret and secret values in cleartext, so avoid it. Evidence: [§7](#7-self-hosted-specifics).
6. **Redaction:**
   - Buffer all output as raw bytes, decode once, then mask the full text before truncating it, so no secret is ever split at a chunk or truncation boundary.
   - Mask a bounded set of variants: raw, each line of a multiline value, JSON-escaped, URL-encoded, base64 (std and url-safe) with the GitHub-style 1- and 2-byte shifted forms with partial edge characters dropped, and hex.
   - Use one regex alternation, longest pattern first. It beat a JS Aho-Corasick in a local V8 benchmark.
   - Skip values shorter than 4 characters and warn about them.
   - Replace matches with a fixed token that includes the key, e.g. `[infisical:DB_PASSWORD]`.

   Evidence: [§8](#8-how-others-do-it-and-redaction-best-practice).
7. **Spawning:**
   - `spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ['ignore','pipe','pipe'] })`, without a shell.
   - Env order is base env, then secrets, then forced vars. Strip `INFISICAL_*` and bb internals from what the child inherits.
   - Kill the process group with `process.kill(-pid, 'SIGTERM')`, then `SIGKILL` after a grace period, on timeout or abort.
   - Cap the in-memory capture well below bb's 32 MiB CLI result limit.

   Evidence: [§9](#9-process-spawning-in-node).
8. **Skip the Infisical Agent daemon and the MCP server for this flow.** Agent Vault (Infisical's credential-less proxy for AI agents) is the "right" long-term model for HTTP and MCP credentials, but it does not cover arbitrary CLI commands that need env vars. Evidence: [§5](#5-infisical-agent-daemon) and [§6](#6-mcp-server-and-infisical-guidance-for-ai-agents).
9. **Check that the server is at least v0.150.0, the first release with `/api/v4/secrets` according to the MCP README.** `/api/status` does not report a version, so on a 404 from v4, report "server too old" rather than silently falling back. Evidence: [§2](#2-secrets-api).

---

## 1. Universal Auth

**Login**

- Request: `POST {site}/api/v1/auth/universal-auth/login` with body `{ clientId, clientSecret, organizationSlug? }`.
- Response: `{ accessToken, expiresIn, accessTokenMaxTTL, tokenType: "Bearer" }`.
- Source: [IF `routes/v1/identity-universal-auth-router.ts#L34`](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/routes/v1/identity-universal-auth-router.ts#L34) and the [API reference](https://infisical.com/docs/api-reference/endpoints/universal-auth/login).
- On cloud the route sits in the `writeLimit` bucket.

**Defaults set when Universal Auth is attached to an identity** ([router#L177-L220](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/routes/v1/identity-universal-auth-router.ts#L177-L220)):

| Setting | Default |
|---|---|
| `accessTokenTTL` | 2592000 s (30 d) |
| `accessTokenMaxTTL` | 2592000 s (30 d) |
| `accessTokenNumUsesLimit` | 0 (unlimited) |
| `accessTokenPeriod` | 0 |
| `clientSecretTrustedIps` | `0.0.0.0/0, ::/0` |
| `accessTokenTrustedIps` | `0.0.0.0/0, ::/0` |
| `lockoutEnabled` | true |
| `lockoutThreshold` | 3 |
| `lockoutDurationSeconds` | 300 |
| `lockoutCounterResetSeconds` | 30 |

- **The docs contradict each other on the default TTL.** The config table says 2592000 s, but the FAQ says "the default TTL is `7200` seconds" ([universal-auth.mdx L74-L75 vs L171](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/docs/documentation/platform/identities/universal-auth.mdx#L171)). The code says 2592000 s. Use `expiresIn` from the response rather than either number.
- The server caps every JWT at `MAX_MACHINE_IDENTITY_TOKEN_AGE`, default `90d` ([env.ts#L440-L443](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/lib/config/env.ts#L440)). `/api/status` exposes it as `maxIdentityAccessTokenTTL`.

**Renew**

- The real route is `POST /api/v1/auth/token/renew` with body `{ accessToken }`. It returns the same shape as login ([IF `routes/v1/identity-access-token-router.ts#L9`](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/routes/v1/identity-access-token-router.ts#L9)).
- **Docs bug:** the periodic-token section shows `POST /api/v1/auth/universal-auth/renew` with a Bearer header ([universal-auth.mdx#L200](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/docs/documentation/platform/identities/universal-auth.mdx#L200)). That route does not exist in the server source.
- A renew **signs a new JWT**, so you must swap in the new token. It fails with "reached its max TTL" once the time since first issue exceeds `accessTokenMaxTTL`, and with "Cannot renew exhausted access token" when the uses are gone ([identity-access-token-service.ts#L620](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/identity-access-token/identity-access-token-service.ts#L620), [#L636](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/identity-access-token/identity-access-token-service.ts#L636)).
- If `accessTokenPeriod > 0`, the token can be renewed without limit and TTL and max TTL are ignored ([docs L77, L182-L189](https://infisical.com/docs/documentation/platform/identities/universal-auth)).

**Number of uses**

- When `accessTokenNumUsesLimit > 0`, the server decrements a Redis counter on **every authenticated request** and rejects the token at 0 ([service#L482-L530](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/identity-access-token/identity-access-token-service.ts#L482)). Keep it at 0 for a long-lived process.
- The client secret has its own limit, `numUsesLimit`, which counts logins. It defaults to 0. When the limit is reached the secret is revoked ([identity-ua-service.ts#L278-L292](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/identity-ua/identity-ua-service.ts#L278)).
- With an unlimited secret, usage writes are debounced to one per 10 s ([#L99](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/identity-ua/identity-ua-service.ts#L99)), so frequent logins are cheap on the database. The server still has to do the work of each login, though.

**Client secret TTL**

- Defaults to `0`, meaning it never expires. Once past its TTL, the secret is marked revoked on the next login attempt ([identity-ua-service.ts#L255-L276](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/identity-ua/identity-ua-service.ts#L255); [docs L115](https://infisical.com/docs/documentation/platform/identities/universal-auth)).
- Trusted IPs are checked separately for the client secret (at login) and for the access token (on every request) ([docs L92-L93](https://infisical.com/docs/documentation/platform/identities/universal-auth)).
- Lockout is per identity and client ID: by default, 3 failures lock it for 300 s. A plugin that retries with a bad secret will lock itself out, so don't retry a 401 from login.

**Best practice for a long-lived process.** This is derived from the above; the docs prescribe no specific strategy.

- Keep one token per identity in memory and never persist it.
- Use single-flight login, so concurrent runs share one in-flight promise.
- Refresh proactively at about 80% of `expiresIn`.
- On a 401 from a secrets call, re-login once, then fail.
- Store client secrets in the macOS Keychain or bb's secret store, not in plugin config JSON.

## 2. Secrets API

**v4 is current; v3 is deprecated.**

- The API reference documents `GET /api/v4/secrets` for listing and `GET /api/v4/secrets/{secretName}` for a single secret ([IF `docs/api-reference/endpoints/secrets/list.mdx`](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/docs/api-reference/endpoints/secrets/list.mdx); [API reference](https://infisical.com/docs/api-reference/endpoints/secrets/list)).
- Every `/api/v3/secrets/raw*` route is marked `deprecated: true` in the OpenAPI schema, although it still works ([IF `routes/v3/deprecated-secret-router.ts#L183`](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/routes/v3/deprecated-secret-router.ts#L183)).
- The CLI uses v4 for reads ([CLI `packages/api/api.go#L952`](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/api/api.go#L952)).
- The Node SDK still uses `/api/v3/secrets/raw` ([SDK `src/api/endpoints/secrets.ts#L19`](https://github.com/Infisical/node-sdk-v2/blob/bb111ccb74c05ade551b1f49cb2417a48d66142e/src/api/endpoints/secrets.ts#L19)).
- The MCP README says v4 appeared in self-hosted **v0.150.0**, and that `viewSecretValue=false` is honoured from **v0.116.0** ([infisical-mcp-server README](https://github.com/Infisical/infisical-mcp-server#readme)).

**`GET /api/v4/secrets` query parameters** ([IF `routes/v4/secret-router.ts#L84-L157`](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/routes/v4/secret-router.ts#L84)):

| Parameter | Default and notes |
|---|---|
| `projectId` | Required in practice |
| `environment` | Env slug |
| `secretPath` | `/`; trailing slash removed |
| `viewSecretValue` | true |
| `expandSecretReferences` | true |
| `recursive` | false |
| `includePersonalOverrides` | false; not relevant to identities |
| `includeImports` | **true** |
| `tagSlugs` | Comma-separated |
| `metadataFilter` | `key=a,value=b\|key=c,value=d`, up to 10 pairs |

- Parameter names are camelCase. v3 used `workspaceId` and `include_imports`, which is why the SDK sends those.
- **The CLI always sends the booleans explicitly** because "v4 defaults these to true" ([api.go#L937-L942](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/api/api.go#L937)). Do the same.

**Response:**

```
{
  secrets: [{ id, secretKey, secretValue, secretValueHidden, secretPath?, type, version, tags?, secretMetadata?, secretComment, ... }],
  imports?: [{ secretPath, environment, folderId?, secrets: [...] }]
}
```

- The response carries an `ETag` header and returns `304` when `If-None-Match` matches ([secret-router.ts#L160-L262](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/routes/v4/secret-router.ts#L160)).

**Fetching specific secrets by name**

- There is no multi-name parameter. The v4 routes are `GET /`, `GET /id/:secretId` and `GET /:secretName`, plus writes ([secret-router.ts](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/routes/v4/secret-router.ts)).
- Two ways to get N named secrets in one call:
  - List the folder and filter on the client. This is cheapest, and it is cached server-side.
  - Group the secrets by tag or metadata and use `tagSlugs` or `metadataFilter`.
- The single-secret route is one call per name, which is slower for N > 1.

**References**

- Syntax ([secret-reference docs](https://infisical.com/docs/documentation/platform/secret-reference)):
  - `${KEY}` refers to the same env and folder.
  - `${env.KEY}` refers to the root of another env.
  - `${env.path.to.KEY}` refers to a folder in another env.
- With `expandSecretReferences=true` the server expands references using the caller's permissions. A reference the identity can't read stays unresolved.
- The docs say references "reconstruct values on the client side", but in v4 the expansion happens server-side, controlled by that flag.
- **v4 only:** relative resolution inside imported secrets. A local `${KEY}` in an imported secret resolves against the importing env first, then the source env, then becomes an empty string. Only one level of imports is searched during expansion.
- Cross-project references need an org-level toggle. With the toggle off, they resolve to empty strings.

**Imports**

- The docs say: "If two imports carry a secret with the same name, the value from the bottom-most import wins."
- The CLI merges imports **in reverse**, so the last import wins, and never overrides the folder's own keys ([CLI `packages/util/secrets.go#L259-L290`](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/util/secrets.go#L259)).
- The Node SDK iterates imports **forward**, so the first import wins ([SDK `src/custom/secrets.ts` `listSecretsWithImports`](https://github.com/Infisical/node-sdk-v2/blob/bb111ccb74c05ade551b1f49cb2417a48d66142e/src/custom/secrets.ts)). That contradicts the docs. Follow the CLI.

## 3. Performance, caching, change detection

**Rate limits on self-hosted**

- `@fastify/rate-limit` is registered only when `isProductionMode && isCloud` ([IF `server/app.ts#L153`](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/app.ts#L153)). `isCloud` is set only when `LICENSE_SERVER_V2_SERVICE_KEY` is present ([env.ts#L799](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/lib/config/env.ts#L799)).
- So a normal self-hosted instance has **no request rate limiting**, and the per-route `rateLimit` configs are inert there.
- The cloud defaults are: secrets 60/min, read 60, write 200, global 600/min per IP, overridable per plan ([rateLimiter.ts#L22-L32](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/config/rateLimiter.ts#L22); [inject-rate-limits.ts](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/plugins/inject-rate-limits.ts)).
- I found no environment variable to enable limits on self-hosted.

**Server-side caching** ([secret-v2-bridge-service.ts#L1405-L1515](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/secret-v2-bridge/secret-v2-bridge-service.ts#L1405)):

- List results are cached in Redis, encrypted with the project's KMS data key and zstd-compressed. The key covers project, DAL version, actor, permission fingerprint and a hash of the request parameters. The TTL is 10 min ±2 min of jitter ([secret-v2-bridge-dal.ts#L28](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/secret-v2-bridge/secret-v2-bridge-dal.ts#L28)).
- Any secret write bumps the project's DAL version and deletes the day's ETag hash. Writes also invalidate projects that consume this one through cross-project grants ([dal.ts#L45-L67](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/services/secret-v2-bridge/secret-v2-bridge-dal.ts#L45)).
- **ETag / If-None-Match:**
  - The ETag is a hash of the serialised payload.
  - The server stores it under `secret-etag:{projectId}:{UTC day}` with field `{actorId}:{permissionFingerprint}:{paramsHash}` and a 15-minute TTL that is refreshed on each read ([keystore.ts#L341](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/keystore/keystore.ts#L341)).
  - A matching `If-None-Match` returns `304` right after the permission-fingerprint lookup. There is no permission evaluation, no decryption and no audit-log entry; it is recorded only in read activity.
  - Because the ETag is a content hash, a stale stored field (after 15 min idle, or after the UTC day rolls over) costs one full fetch but returns the same ETag.
- **This is the best change-detection mechanism for us.** It is cheap, correct after writes, and the CLI's `--watch` (10 s default interval) and Agent templates both rely on it ([CLI run.go#L427](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/cmd/run.go#L427), [agent.go#L917](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/cmd/agent.go#L917)).
- Since commit `0ce7e80` (2026-11-19), every route also gets a generic `@fastify/etag` ([server/plugins/etag.ts](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/plugins/etag.ts)). That ETag is computed after the full response is built, so it saves bandwidth but no server work.
- Secret-level ETag work dates back to at least 2026-05 (PR #6354, "inc-52-etag"). The exact first release is unverified.

**Push mechanisms**

- Webhooks: `secrets.modified` events, signed with `x-infisical-signature: t=<ts>;<sig>` ([webhooks docs](https://infisical.com/docs/documentation/platform/webhooks)).
- Event Subscriptions over SSE (`POST /api/v1/events/subscribe/project-events`; events `secret:create`, `secret:update`, `secret:delete` and `secret:import-mutation`) are an **Enterprise-licensed** feature with no replay ([event-subscriptions docs](https://infisical.com/docs/documentation/platform/event-subscriptions)).
- Both are overkill here, because the ETag revalidation is a single round trip on the LAN.

**How official clients cache:**

| Client | Caching |
|---|---|
| Node SDK v5 | None ([source](https://github.com/Infisical/node-sdk-v2/tree/bb111ccb74c05ade551b1f49cb2417a48d66142e/src)). 10 s request timeout, 4 retries on 429 and connection errors ([base.ts#L21](https://github.com/Infisical/node-sdk-v2/blob/bb111ccb74c05ade551b1f49cb2417a48d66142e/src/api/base.ts#L21), [retry.ts#L9](https://github.com/Infisical/node-sdk-v2/blob/bb111ccb74c05ade551b1f49cb2417a48d66142e/src/api/retry.ts#L9)). |
| Python SDK | `cache_ttl`, 60 s by default ([python.mdx#L59](https://infisical.com/docs/sdks/languages/python)) |
| Go SDK | `CacheExpiryInSeconds`, 0 (off) by default ([go.mdx#L100](https://infisical.com/docs/sdks/languages/go)) |
| CLI | With user login, writes an encrypted backup to disk on every successful fetch and serves it only when offline. The key is kept in the OS keyring ([secrets.go#L321](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/util/secrets.go#L321), [#L392-L408](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/util/secrets.go#L392)). Not used for `--token` or machine identities. |
| Infisical Agent | Polls templates (default `5m`) and re-renders only when the ETag changes ([agent docs](https://infisical.com/docs/integrations/platforms/infisical-agent)) |
| Doppler CLI | ETag plus `If-None-Match` against an encrypted fallback file, max age 14 d ([DopplerHQ api.go#L263](https://github.com/DopplerHQ/cli/blob/4af248f8626b13da8fef4e307c6e2377d124a287/pkg/http/api.go#L263), [run.go#L42](https://github.com/DopplerHQ/cli/blob/4af248f8626b13da8fef4e307c6e2377d124a287/pkg/cmd/run.go#L42)) |

**Should secrets be cached in memory for N seconds?** Yes, but short and in memory only. Suggested shape:

- Keep `{body, etag, fetchedAt}` per request key.
- Within 5–10 s, reuse it with no request. After that, always revalidate with `If-None-Match`.
- This bounds staleness after a secret rotation to seconds, and the steady-state cost is one 304 round trip.
- On a network error, optionally serve the last value if it is under some max age (e.g. 10 min) and say so on stderr. That matches the CLI and Doppler offline behaviour without any disk persistence.

## 4. Client options

| | Plain `fetch` (recommended) | `@infisical/sdk` 5.3.1 | `infisical` CLI |
|---|---|---|---|
| Dependencies | None. Node 24's built-in undici. | `@aws-sdk/credential-providers`, `@smithy/*`, `@aws-crypto/sha256-js`, `zod`, and even `typescript` as a runtime dependency. Unpacked size about 711 kB before dependencies. Pure TypeScript, **no native code** in v5 ([package.json](https://github.com/Infisical/node-sdk-v2/blob/bb111ccb74c05ade551b1f49cb2417a48d66142e/package.json)). | A Go binary that must be installed (Homebrew) and kept updated. Releases are almost daily (v0.45.11 to v0.45.13 in 3 days). |
| Secrets API | v4, ETag | v3 (deprecated), drops the ETag header, no cache, imports merged first-wins | v4 |
| Auth | About 30 lines | `universalAuth.login/renew` | `infisical login --method=universal-auth … --plain --silent`, then `--token` |
| Per-run cost | One HTTP request, or zero when cached | One request | Process spawn, its own HTTPS client, and its own TLS trust (Go reads the macOS keychain). Needs a token passed via `--token` or `INFISICAL_TOKEN`, so the token appears in argv or the child env. |
| Masking | Ours | Ours | `infisical run` passes stdio straight through and does **no masking** ([run.go#L223-L290](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/cmd/run.go#L223)). We would still need our own capture. |

- The CLI's `--domain` default is `https://app.infisical.com/api`. Override it with `--domain` or `INFISICAL_DOMAIN`; `INFISICAL_API_URL` is legacy ([root.go#L215](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/cmd/root.go#L215)). The CLI appends `/api` itself.
- `infisical export` has the same fetch path.
- Recommendation: plain `fetch`. It has the fewest moving parts, the current API, ETag support, and no extra process per run.

## 5. Infisical Agent daemon

- The Agent authenticates, renews tokens and writes them to **sinks** (files). It renders **Go `text/template` files** from secrets and dynamic-secret leases, polling each template at a default of `5m`. Its persistent cache works **only in Kubernetes**. It retries 3 times with a 200 ms base delay and 5 s max ([agent docs](https://infisical.com/docs/integrations/platforms/infisical-agent)).
- It is overkill here. It writes secrets and tokens to files, its 5-minute polling makes data staler than our ETag approach, and it adds a second daemon. The plugin process is already a long-lived owner of tokens.
- The Agent would only make sense to keep credentials out of the bb process entirely, which is not a goal under our threat model.

## 6. MCP server and Infisical guidance for AI agents

**Docs MCP** (`https://infisical.com/docs/mcp`)

- Documentation search only, with no authentication ([model-context-protocol.mdx](https://infisical.com/docs/ai/model-context-protocol)).
- Infisical pairs it with an [`Infisical/ai-skills`](https://github.com/Infisical/ai-skills) repo.

**[`Infisical/infisical-mcp-server`](https://github.com/Infisical/infisical-mcp-server)**

- Offers secret CRUD, project, environment and folder tools, authenticated with Universal Auth or a token.
- `INFISICAL_HOST_URL` points it at a self-hosted instance.
- By default **every tool is exposed and secret values are returned**. Infisical recommends restricting it:
  - `INFISICAL_ENABLED_TOOLS=list-projects,list-secrets,get-secret,list-folders`
  - `INFISICAL_MASK_SECRET_VALUES=true`, which sends `viewSecretValue=false` so values never reach the model.
- It is useful as a companion for letting agents *discover key names*, but it is not a way to inject secrets.

**Agent Vault** ([why-agent-vault](https://infisical.com/docs/documentation/platform/agent-vault/why-agent-vault))

- This is Infisical's stated position on AI agents: "AI agents … are *nondeterministic* … the code written by these agents is *untrusted*."
- It lists these risks:
  - prompt-injection exfiltration
  - **exposure to the model provider** ("If your agent prints an environment variable … the model provider receives the credential")
  - excessive access
  - long-lived credentials
  - no audit trail
- Its answer is that credentials never enter the agent's environment. The agent holds a session token and sends traffic through a proxy (`HTTPS_PROXY`) that injects credentials into HTTP and MCP requests. Sessions are checked every 60 s.
- There are guides for Claude Code, Codex, Cursor and OpenCode ([guides](https://github.com/Infisical/infisical/tree/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/docs/documentation/platform/agent-vault/guides)).
- Agent Vault doesn't fit our case. Our design does put secrets into the child process's env, which the agent controls through the command it chooses. The agent can therefore exfiltrate secrets deliberately (`env`, `base64`, a curl to a remote host), and masking is only a guard against accidents. That matches the stated threat model, but the docs should state it plainly.
- I found no license gate for Agent Vault in `ee/services/license`; this is unverified.

## 7. Self-hosted specifics

**Site URL and paths**

- The server needs `SITE_URL`, "an absolute URL including the protocol" ([envars.mdx#L37](https://infisical.com/docs/self-hosting/configuration/envars)).
- The HTTP API lives under `{SITE_URL}/api/...`: v1 auth, v4 secrets, and the unauthenticated `/api/status`. `/api/status` reports Redis status and `maxIdentityAccessTokenTTL` but **no version** ([routes/index.ts#L5205](https://github.com/Infisical/infisical/blob/169c921ac0b959f9ba84fc2d84ef439f647a8cbe/backend/src/server/routes/index.ts#L5205)).
- The SDK's `siteUrl` is the bare origin, and it adds `/api/...` itself. The CLI's `--domain` is also the bare origin, and it appends `/api`.
- Configure one base URL in the plugin and build paths from it.

**TLS with a private CA in Node**

- **bb's plugin host runs Node v24.22.2 with `--use-system-ca --use-env-proxy`**. I saw this in the `ps` output of the running bb app's `bb-plugin-host-worker.mjs` on 2026-11-20 (this is not documented by bb).
- With `--use-system-ca` on macOS, Node trusts certificates in the Default and System keychains that are marked "Always Trust" for SSL ([cli.md `--use-system-ca`](https://github.com/nodejs/node/blob/17dab26e13744ce93c5fe748d8e3716f8efec58c/doc/api/cli.md#--use-system-ca)). Installing the LAN CA in the keychain is therefore enough, with no plugin code.
- `NODE_EXTRA_CA_CERTS` "is only read when the Node.js process is first launched", so the plugin can't set it ([cli.md](https://github.com/nodejs/node/blob/17dab26e13744ce93c5fe748d8e3716f8efec58c/doc/api/cli.md#node_extra_ca_certsfile)).
- `tls.setDefaultCACertificates()` (v24.5+) replaces the default trust store for the **whole thread**. Don't call it from a plugin that shares a process with others ([tls.md](https://github.com/nodejs/node/blob/17dab26e13744ce93c5fe748d8e3716f8efec58c/doc/api/tls.md#tlssetdefaultcacertificatescerts)).
- For a scoped CA without touching the keychain: `fetch(url, { dispatcher: new undici.Agent({ connect: { ca: [...tls.getCACertificates('default'), pem] } }) })`.
  - Pass the defaults along with your PEM, because an explicit `ca` replaces the defaults.
  - Node's bundled undici is 7.30.1. The `dispatcher` option needs the `undici` npm package's `Agent` and is not documented in Node's own API docs. **Unverified:** compatibility between an npm undici and the bundled `fetch`.
  - `getCACertificates` was added in v23.10 and v22.15.
- `--use-env-proxy` makes `fetch` honour `HTTPS_PROXY` and `NO_PROXY` ([cli.md](https://github.com/nodejs/node/blob/17dab26e13744ce93c5fe748d8e3716f8efec58c/doc/api/cli.md#--use-env-proxy)). If bb's environment ever sets a proxy, the LAN Infisical host must be in `NO_PROXY`.

**HTTP on the LAN**

- Infisical listens on `PORT` 8080 over plain HTTP by default. TLS is normally terminated by a reverse proxy.
- `fetch` to `http://` works, but the client secret, bearer tokens and every secret value cross the LAN in cleartext. Prefer TLS.
- The bb host-side `WebFetch` notes don't apply, since this is the plugin's own `fetch`.

## 8. How others do it, and redaction best practice

**1Password `op run`**

- "Secrets printed to stdout or stderr are concealed by default". The output reads `<concealed by 1Password>`, and `--no-masking` turns it off ([op run reference](https://www.1password.dev/cli/reference/commands/run/)).
- `op` is closed source. Its implementation (encodings, chunk handling, TTY) is **undocumented**.

**Doppler `doppler run`**

- Passes stdio straight through to the child, with no masking.
- `--forward-signals` defaults to true only when stdout is not a TTY ([run.go#L688](https://github.com/DopplerHQ/cli/blob/4af248f8626b13da8fef4e307c6e2377d124a287/pkg/cmd/run.go#L688)).
- ETag plus encrypted fallback cache (see §3).

**Infisical `infisical run`**

- No masking.
- Forwards **all** signals to the child process (not the process group) and exits with the child's status ([run.go#L261](https://github.com/Infisical/cli/blob/bca3c305f3e7d4d7aba5064894a7f39e367bee44/packages/cmd/run.go#L261)).

**GitHub Actions runner** (source):

- **Registered variants:** for each secret, the runner registers the value plus encodings:
  - base64
  - base64 of the value with its first 1 or 2 bytes dropped, to handle the 3-byte alignment when the value is embedded, e.g. `base64(user:pass)`
  - command-line `"` escaping, expression escaping, JSON-string escaping, `Uri.EscapeDataString`, XML escaping, trimmed double quotes, and two PowerShell `&`-split variants that skip sections under 6 characters

  ([HostContext.cs#L103-L113](https://github.com/actions/runner/blob/7e211dc69c347b78fc398e630e74facb11a13235/src/Runner.Common/HostContext.cs#L103), [ValueEncoders.cs](https://github.com/actions/runner/blob/7e211dc69c347b78fc398e630e74facb11a13235/src/Sdk/DTLogging/Logging/ValueEncoders.cs)).
- **Base64 gap:** the shifted forms are still full `ToBase64String` output, padding and trailing partial character included ([#L146-L159](https://github.com/actions/runner/blob/7e211dc69c347b78fc398e630e74facb11a13235/src/Sdk/DTLogging/Logging/ValueEncoders.cs#L146)). They miss a secret that is followed by more bytes. Our implementation can do better by dropping the last 1–2 characters and the padding.
- **Multiline:** the runner registers the whole trimmed value *and* each non-empty trimmed line, because "individual lines are processed from STDOUT of child processes" ([Worker.cs#L160-L172](https://github.com/actions/runner/blob/7e211dc69c347b78fc398e630e74facb11a13235/src/Runner.Worker/Worker.cs#L160)).
- **Matching:** each secret is searched with ordinal `IndexOf`. Overlapping matches are merged into ranges and each range becomes `***` ([SecretMasker.cs#L216-L296](https://github.com/actions/runner/blob/7e211dc69c347b78fc398e630e74facb11a13235/src/Sdk/DTLogging/Logging/SecretMasker.cs#L216)). Masking runs per log line.
- **Docs:** "automatic redaction is not guaranteed". Don't use structured data (JSON, YAML) as a secret. Register transformed or derived values, and use `::add-mask::` for values that are not secrets ([secure-use reference](https://docs.github.com/en/actions/reference/security/secure-use)). The docs give no minimum length.

**Codex**

- `shell_environment_policy` filters the env of agent shell commands. The default exclude patterns are `*KEY*`, `*SECRET*` and `*TOKEN*`, but `ignore_default_excludes` **defaults to true**, so by default those variables are *inherited* ([config_types.rs#L232-L271](https://github.com/openai/codex/blob/0bfb8467da6ace1d0628f36fcda905084d3e0e96/codex-rs/protocol/src/config_types.rs#L232), [shell_environment.rs#L146-L152](https://github.com/openai/codex/blob/0bfb8467da6ace1d0628f36fcda905084d3e0e96/codex-rs/protocol/src/shell_environment.rs#L146)).
- This doesn't affect our child process, because the plugin spawns it, not Codex.

**Claude Code**

- Its documented pattern is to deny reading secret files: `"deny": ["Read(./.env)", "Read(./.env.*)"]` ([settings docs](https://code.claude.com/docs/en/settings)).
- I found no first-party output-masking feature in Claude Code.

**Concrete redaction rules for the plugin.** These are synthesised from the above; the benchmark is our own.

1. **Mask after the process ends, on the whole decoded buffer, before any truncation.** Concatenate the `Buffer` chunks, then decode UTF-8 once. This avoids both the chunk-boundary split problem and split multibyte characters. If you ever stream, hold back `maxPatternLen − 1` characters between chunks.
2. **Variants per value** (deduplicated, each at least the minimum length):
   - raw
   - trimmed
   - each line of a multiline value (trimmed, non-empty)
   - `JSON.stringify(v).slice(1,-1)`
   - `encodeURIComponent(v)`
   - base64 and base64url at offsets 0, 1 and 2, with padding and the last partial character removed
   - lowercase hex

   Never derive variants for values shorter than 4 characters (`true`, `1`, `dev`). Warn about them instead of masking them, because masking them would wreck output. The runner's 6-character floor applies only to the PowerShell sections.
3. **Matching:** one `RegExp` that joins the escaped variants, longest first, with the `g` flag, then `String.replace`. A local benchmark on Node 24.10 (32-character secrets, random log lines):

   | Secrets | Output | Regex | `split`/`join` loop | JS Aho-Corasick (Map trie) |
   |---|---|---|---|---|
   | 100 | 10 MB | 82 ms | 116 ms | 236 ms |
   | 1000 | 10 MB | 188 ms | 1205 ms | 391 ms |

   V8's Irregexp handles a large literal alternation well, so Aho-Corasick isn't worth it at our scale. Rebuild the regex only when the secret set changes, i.e. when the ETag changes.
4. **Replacement:** use `[infisical:KEY]` instead of `***`. The agent learns which variable was printed without seeing the value. Merge overlapping matches by using longest-first alternation.
5. **Cover both streams, and include the command's exit message** in what gets masked.
6. **Say plainly that this protects against accidents only.** The child can transform values (`rev`, `xxd`, compression), and masking can't stop that.

## 9. Process spawning in Node

**bb constraints** (bb plugin authoring reference, `references/backend-cli-agents.md` in the bb-plugin-authoring skill):

- `bb.cli.register` gives `run(argv, ctx)` with `ctx: { cwd?, threadId?, projectId?, signal }` and returns `{ exitCode, stdout?, stderr? }`.
- Combined stdout and stderr must fit `PLUGIN_CLI_OUTPUT_MAX_BYTES` = 32 MiB. A larger result is rejected, not clipped.
- `run` executes on the **server** machine. For threads on enrolled remote machines, cwd paths refer to another host, so check that the thread's host is the server host before spawning.
- **No caller environment is passed in `ctx`.** The child inherits the plugin host's env (PATH, nvm and so on), not the agent shell's. That is an open design point.
- The SDK exposes `experimental_spawnHostProcess` and `experimental_sanitizeInheritedChildProcessEnv` (`@get-bb/plugin-sdk/process` and `/host`). Their semantics were not researched; read them before hand-rolling.

**Node semantics** ([child_process.md](https://github.com/nodejs/node/blob/17dab26e13744ce93c5fe748d8e3716f8efec58c/doc/api/child_process.md), [process.md](https://github.com/nodejs/node/blob/17dab26e13744ce93c5fe748d8e3716f8efec58c/doc/api/process.md)):

- **Process group:** `detached: true` on POSIX makes the child "the leader of a new process group and session" (setsid). You can then signal the whole tree with `process.kill(-child.pid, sig)`.
- **The built-in `timeout`, `killSignal` and `signal` options only kill the direct child.** A shell or `npm` wrapper leaves grandchildren running, and they can hold the stdout pipe open, so `'close'` never fires. Instead:
  1. Run your own timer, or listen on `ctx.signal`.
  2. Send `SIGTERM` to `-pid`.
  3. Wait a grace period (e.g. 5 s).
  4. Send `SIGKILL` to `-pid`.
  5. After `'exit'`, destroy the stdio streams if `'close'` hasn't come within a short window.
- **Exit code:** the `'close'` event gives `code` or `signal`. Map a signal to `128 + signo`, as shells do.
- **Env:**
  - Order is `{...baseEnv, ...secrets, ...forced}`.
  - Drop the plugin's own `INFISICAL_*` and credential variables from the base.
  - Reject secret keys that would clobber `PATH`, `HOME`, `NODE_OPTIONS`, `LD_*` or `DYLD_*`, unless they are explicitly allowed.
  - Values must be strings without NUL characters.
- **No shell:** use `spawn(file, args)` without `shell: true`. If users need `&&`, they can write `bb infisical run -- sh -c '…'` themselves. That matches `infisical run --command` and `doppler run --command`.
- **stdin:** use `'ignore'`. There is no interactive channel through bb CLI proxying.
- **Output caps:** keep an in-memory cap per stream (e.g. 8 MiB). When it's exceeded, keep the head and tail, with an overlap of `maxPatternLen` around the cut. Mask, then truncate with a marker. Always stay under bb's 32 MiB.

---

## Open questions / unverified

- **Infisical server version on the LAN.** Need ≥ v0.150.0 for v4 and a version with secret ETag support; that support is at least as old as 2026-05, but the exact release is unverified. `/api/status` exposes no version; check the deployment's image tag.
- **The default access-token TTL** is 2592000 s in code and in the docs table, but 7200 s in the FAQ. Read `expiresIn` at runtime.
- **The renew endpoint** is documented as `/api/v1/auth/universal-auth/renew` in one place. The code only has `/api/v1/auth/token/renew`.
- **Order of the server's `imports` array** relative to the dashboard order is assumed from the CLI's reverse iteration plus the "bottom-most wins" docs, not verified on the server.
- **Using undici's `Agent` as a `dispatcher`** with Node's built-in `fetch` from an npm `undici` version was not tested. Using the keychain with `--use-system-ca` avoids the question.
- **bb's plugin-host Node flags** (`--use-system-ca --use-env-proxy`) were observed in `ps`, not documented by bb, and may change.
- **bb plugin CLI runs get no caller env, so the child gets the host's PATH, not the agent's.** Does `@get-bb/plugin-sdk/process` `experimental_spawnHostProcess` resolve this, or should the plugin read the thread's env some other way?
- **1Password `op run` masking internals** (encodings, chunking, TTY effects) are closed source and undocumented.
- **Agent Vault licensing on self-hosted** was not confirmed.
- **CLI startup cost** was not measured, because the `infisical` CLI is not installed here.

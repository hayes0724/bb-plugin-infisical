# Spec: `infisical` bb plugin

Status: agreed 2026-11-20; per-identity site URLs added in v1.3.
Evidence for every API and engine choice: [`docs/research/infisical-agent-secrets.md`](research/infisical-agent-secrets.md) (cited below as R§n).

## 1. Purpose and threat model

Give agents in bb threads easy, centrally managed access to secrets in Infisical (Cloud or self-hosted), using Universal Auth machine identities that the user supplies.

- **Goal:** ease of use and one place to manage which agent gets which secret.
- **Threat model:** accidental leakage only, i.e. an agent copying a secret into a committed file, PR text, a log or a thread message. Values an agent sees reach its model provider, and a determined agent can always transform values (`rev`, `xxd`). Say this plainly in the README and the skill.
- **Portability:** the plugin runs in the bb server on any machine (macOS or Linux). Nothing in the design may assume one host: no hardcoded paths, users or hostnames beyond the `siteUrl` default.

## 2. Environment assumptions

| Fact | Value |
|---|---|
| Infisical URL | per identity; new identities default to `https://app.infisical.com` (setting `siteUrl`) |
| Server version | ≥ v0.150.0: has `GET /api/v4/secrets` and secret ETags |
| TLS | A certificate the bb server's Node trusts. No CA handling in the plugin |
| Trusted-IP restriction | Not used (needs an Infisical licence) |
| bb machines | `run` executes on the bb server host; threads on enrolled machines use auto-inject |

## 3. Plugin shape

- Plugin id `infisical`, repository `https://github.com/hayes0724/bb-plugin-infisical`. Develop with `bb plugin install . --yes`.
- Standard bb plugin layout: `package.json` with a `bb` block (`server`, `app`, `skills`), TypeScript, `vitest`, `npm run build` = `tsc --noEmit && bb plugin build .`.
- `server.ts` registers: the settings, the CLI (`bb infisical`), the provider env resolvers (auto-inject), `contributeInstructions`, and the expiry schedule.
- `app.tsx` registers the identity pending interaction, Settings section, and compact submitted identity timeline renderer. Plugin-owned controls are vendored from the @bb registry pinned to desktop-v0.50.1.
- `skills/infisical/SKILL.md`: how agents use the plugin (see §7.7).
- Dependencies: `zod`. No Infisical SDK, no Infisical CLI (R§4).

### Settings (`bb.settings.define`)

| Key | Type | Default |
|---|---|---|
| `siteUrl` | string | `https://app.infisical.com` |

`siteUrl` is the default site URL for new identities. Each identity stores its
own `siteUrl` (§4), so one bb can use several Infisical servers; changing the
setting doesn't move saved identities. Identities stored without one get the
setting's value on load, written back once.

Identities are not settings (they are a list, each with its own secret); see §4.

## 4. Identities

### Record

```ts
type Identity = {
  name: string;                 // unique, [a-z0-9-]+, used in --identity and errors
  siteUrl: string;              // http(s) Infisical origin (optional path prefix), no credentials/query/fragment; trailing "/" dropped. Changing it requires re-entering clientSecret
  scope: { kind: "global" } | { kind: "project"; projectId: string }; // bb project id
  clientId: string;
  clientSecret: string;         // never logged, never returned by any command
  clientSecretExpiresAt: string | null; // ISO date, or null = Never (form default)
  infisicalProjectId: string;
  environment: string;          // env slug, e.g. "prod"
  secretPaths: string[];        // ≥1 folder, e.g. ["/gitea", "/github", "/apis/**"]; a trailing "/**" includes every subfolder
  keys?: string[];              // optional filter; omitted = every key in those folders
  readable: boolean;            // default true: `get` may return values
  autoInject: boolean;          // default false; requires readable === true
  gitMappings: { match: string; key: string; username: string }[]; // match = "host/owner"
};
```

### Storage

- One JSON file in the plugin's data directory, mode `0600`, written atomically (temp file + rename). Use `node:fs` (server-local data, allowed by the multi-machine rule).
- Never in bb's database, plugin settings, KV, thread metadata or the frontend.

### Managing identities (only the user)

- `bb infisical identity add` and `bb infisical identity update <name>` open a form in the thread composer with `bb.ui.requestInput` (a `pendingInteraction` renderer in `app.tsx`). Fields: name, scope (this bb project / a picked bb project / all projects), Client ID, Client Secret (password field), Client Secret expiry (Never, 30 days, 90 days, 1 year or date), Infisical project ID, environment, repeatable folder rows (and-subfolders switch serializes `/**`), key rows/checklist, readable, autoInject, git mapping rows.
  - Outside a thread (the user's own terminal) the command fails with a hint to run it from a thread, because the form lives in the composer.
  - Timeline presentation and describeSubmission contain only identity name, action, resolved scope label, environment and counts. No Client Secret, Client ID, project IDs, key names or values. The description says Submitted because validation follows it.
  - Test connection checks the draft without persisting it. Save checks again when inputs change; the server authoritatively validates before writing. After validation/save failure reopen the form with a fixed error, per-field errors and safe non-secret defaults; the Client Secret must be pasted again. Cancellation prints Cancelled. Enter in single-line fields does not submit; Cmd/Ctrl+Enter saves. Errors focus the first invalid field.
  - Name is read-only on Edit. A changed submitted name is rejected with “To rename, remove this identity and add it again.”
  - Turning readable off clears and disables auto-inject. Client and server use the same pure rules for name, secret length, secret-in-metadata, folders, mappings and permissions.
  - `autoInject: true` with `readable: false` is rejected with a clear message.
  - On add/update and storage load, require a Client Secret of at least 16 characters and reject it if it appears in the name, Client ID, Infisical project ID, environment, secret paths, keys, git mapping fields or other identity metadata; invalid submissions show a clear error and save nothing. Invalid stored identities are skipped and reported by `doctor` without printing their fields.
- `bb infisical identity remove <name>` also requires a confirmation form submitted by the user.
- **Migration:** a stored identity with the old `secretPath: string` loads as `secretPaths: [secretPath]` and is rewritten in the new shape on its next save.
- `bb infisical identity list` shows names, scope, project/env/paths, flags and days until the Client Secret expires. Never the Client ID's secret or any value.
- No command lets an agent change identities without the user submitting a form.


### Settings and read RPCs

Settings → Infisical shows a reachability probe (no sign-in on mount or on any refresh), resolved scope labels, folder/key counts, expiry and last-check status, invalid-record warnings, empty/loading/error states and the last 20 audit entries. The status line has three independent parts: Infisical reachability (`status.get` probes without signing in), the login-shell environment (`pending`, `captured` or `fallback`), and git config warnings from the last `checks.run`, daily schedule or full `doctor` (cached with their time; `status.get` never computes them). Run checks and each row’s Check update a stored last-check summary (`last-checks.json` next to `identities.json`, atomic `0600` write: status, fixed message, failure code, folders, counts, key names, aliases, each key's source folder or direct import and its filter/skip state; never values, tokens or credentials; a result that was only paused by the plugin never replaces the last real one); doctor and the daily schedule update it too, so rows show the last result after a restart without signing in. `checks.run` is single-flight: a caller covered by the run in progress shares it, any other waits for it; `identities.list` reports which rows are `checking`, and rows refresh one at a time. A result older than 24 hours is marked Stale and asks for a manual Check. Opening Settings or a row never signs in. When bb reports the plugin starting (HTTP 503 with status starting/loading) or bb itself unreachable (`transport_error`), Settings and forms show a starting/reconnecting state instead of an error; only the status line counts down and retries, other sections wait quietly for bb's refresh. A 503 with any other status (failed, turned off, …) is a terminal state with manual Retry. Live regions announce only reachability and environment-state changes, never countdowns or ages. If the projects lookup fails, scope labels fall back to "Project". A "Keys and where they go" section shows, per view (any project, each bb project with its own identities, or no project) and optionally per identity, each key's converted name and original name, source identity, folder or direct import (environment and path; nested imports show only the first hop), and destinations: auto-inject providers, run/get or run only, git mappings (host/owner and key only), overridden by which identity, skipped (protected or empty name), not loaded (outside the key filter), not injected (over the 32-key limit) and conflicts. It is computed from the last real (not paused) saved-configuration checks, including doctor's, by the same precedence, limit and git budget code the plugin runs (`src/env-map.ts`), without signing in; its freshness line uses those results, git destinations show as pending until the login-shell environment is captured, and its Check button signs in only on click and only for the identities shown. Saves/removals invalidate the identities read so open Settings refreshes.

Add/Edit/Remove open a popover of recent existing threads plus Copy command. Selecting a thread validates it with threads.get, opens the form there and navigates to it. No dedicated thread, embedded chat or spawned agent is involved. Only one form may be open; finish or cancel it before opening another.

The only RPC methods are identity.check, status.get, identities.list, checks.run, activity.list and identity.openForm. None writes identities directly. identity.openForm starts the same human-submitted form loop as the CLI. Agents and the UI both count as RPC clients; pending form payloads are agent-readable through interactions show, so no payload token grants access. A draft check using a stored secret (blank Edit secret) returns status, fixed error copy, counts and warnings, **never key names**: draft project/environment/folders may differ from saved access. Draft checks with a freshly supplied secret may yield original names and their converted aliases. Saved-configuration reads (list, identity list, Settings checks, doctor) may expose all fetched key names and aliases, each key's folder or import source, its filter or skip state and its resolved destination, as list already does; they always use the identity’s saved project/environment/folders, never caller-supplied scope. This distinction is enforced inside the server; no RPC flag can opt a draft into saved-configuration disclosure. No check returns values or credentials; no check persists a draft. `identity.check` accepts `discover: false` (Save) to skip folder discovery; the flag never widens disclosure. Infisical locks an identity (every client secret and caller) for 5 minutes after 3 failed sign-ins within 30 s of each other, so the sign-in itself (`Client.login`, shared by Settings checks, form drafts, `run`, `get`, `list`, `doctor`, git diagnostics and auto-inject) keeps pauses per Infisical site: a locked identity pauses every secret for its Client ID for 5 minutes; any other 401 pauses that secret for 5 minutes and every secret for the Client ID for 35 seconds (longer than Infisical's 30 s failure window, so the plugin can never cause 3 failures in a row); a 429 pauses the Client ID for 60 seconds. Only one sign-in per site and Client ID runs at a time, across every caller and identity name; callers that started together wait and re-check the pause, so simultaneous checks or agent threads cannot add up to 3 failures either. A saved-configuration check still reuses a valid token during a pause. A paused sign-in never reaches Infisical: checks report the pause with the real time left (a locked identity stays Locked and is never told to save a new secret), CLI commands fail with a fixed paused message, and auto-inject skips the identity without warnings or notifications. A general 429 rate limit has its own copy. Failures carry a code (`unreachable`, `rejected`, `locked`, `expired`, `usage_limit`, `busy`, `paused`) classified from Infisical’s fixed error messages. Expected conditions are returned as failed checks or `experimental_PluginRpcRefusal`, never thrown, so they don’t become the plugin’s status detail.

After a successful sign-in/access test, optional environment and folder pickers use `/api/v1/projects/:projectId/environment-folder-tree`. This route accepts identity tokens and requires project membership (unlike environment-by-ID lookup, which requires Read Environments). Typed fields remain available when discovery is unsupported or denied. With a blank Edit secret, discovery is restricted to the saved project, environment and folder roots; a freshly supplied secret can discover project metadata for its draft. Remove confirmation defaults focus to Cancel, describes scope/folders/git impact, and submits only `{confirm:true}`. Existing ISO expiry and multi-folder records continue loading unchanged.

## 5. Which identities apply

For a call with `ctx.threadId` / `ctx.projectId`:

1. Applicable = every global identity plus every identity scoped to that bb project. Without a project (no thread), only global identities.
2. `--identity <name>` (repeatable) narrows to those names; naming one that does not apply is an error.
3. Merge order: global identities first, then project identities, so project values override global values.
4. Two applicable **project** identities defining the same key is an error naming both identities and the key, unless `--identity` selects one of them. The same applies to two global identities.

## 6. Engine

### 6.1 Infisical client (plain `fetch`, R§1–R§4)

- **Sign in:** `POST {siteUrl}/api/v1/auth/universal-auth/login` with `{ clientId, clientSecret }` → `{ accessToken, expiresIn, accessTokenMaxTTL }`.
- **Token cache:** in memory, per identity. Single-flight: concurrent calls await one sign-in. Reuse until 80% of `expiresIn` has passed; sign in again on expiry or on any `401`. Do not use the renew endpoint (R§1). Drop the cached token when an identity is updated or removed.
- **List secrets:** one request per entry in `secretPaths`, sent in parallel: `GET {siteUrl}/api/v4/secrets?projectId=…&environment=…&secretPath=…&includeImports=true&expandSecretReferences=true&recursive=…&viewSecretValue=true`. A path ending in `/**` is sent as its base folder (`/apis/**` → `/apis`) with `recursive=true`; any other path with `recursive=false`. Send every boolean explicitly (R§2). `{siteUrl}` is the identity's own site URL.
- **Several folders, one identity:** merge every folder's secrets (each already merged with its imports). The same key in two folders of one identity, including two subfolders reached through `/**` (use each secret's `secretPath` from the response), is an error naming the identity, the key and both folders. `--identity` cannot resolve it; the fix is renaming one key in Infisical. Overlapping entries (`/apis/**` and `/apis/plane`) are rejected by the form as a duplicate.
- **Imports:** the folder's own secrets beat imports; among imports, the last import wins (the CLI's order, R§2).
- **Keys filter:** applied client-side after the merge.
- **Errors:** a `404` from v4 → "server too old (needs ≥ v0.150.0)". Network errors and timeouts (10 s) → "Infisical unreachable at <siteUrl>". No retries beyond one re-sign-in on `401`.

### 6.2 Secret cache (R§3)

- In memory per (identity, project, env, path entry including its `/**`): `{ body, etag }`, so each folder revalidates on its own.
- Every use revalidates with `If-None-Match`. A `304` reuses the body. There is no time-based reuse and no fallback when the server is unreachable.
- Never write secrets or tokens to disk. Key names are metadata, not secrets: the last-check summary may store them (a name containing the Client Secret is dropped first), never values.

### 6.3 Names

- Every Infisical key is converted to UPPER_SNAKE for env use: uppercase, replace each character outside `[A-Z0-9_]` with `_`, and prefix `_` if it begins with a digit. Examples: `github-deploy-pat` → `GITHUB_DEPLOY_PAT`, `plane` → `PLANE`, `gitea.url` → `GITEA_URL`. Run env, auto-inject, merge keys and masking labels all use the converted name.
- Distinct original keys that convert to one name are an error within a folder, across folders of one identity (including recursive subfolders), or across identities in the same scope. The error names both original keys and their folders/identities. Imports retain their existing same-original-key precedence; conversion never silently overwrites a different original key. Global→project override still works on the converted name.
- Apply the protected-name rule **after conversion**: `PATH`, `HOME`, `SHELL`, `NODE_OPTIONS`, `LD_*`, `DYLD_*` are skipped with warnings. Empty or all-underscore converted names are also skipped with warnings.
- `get`, identity `keys` filters and git mapping `key` accept either original or converted names. `list` includes converted `keys` plus `keyAliases` showing `original → CONVERTED` where they differ. `identity list`, Settings saved checks and fresh-secret form checks also display aliases. Never return values in these views.

### 6.4 Base environment for `run`

- In the background after plugin start, capture the user's login-shell environment once with `$SHELL -ilc env` (null-separated output, e.g. `env -0`, with a 10 s timeout), and cache it in memory. Plugin setup does not wait for it; `run`, `list`, `doctor` and auto-inject with git mappings share the one pending capture, `status.get` reports it as `pending` until it settles, and `doctor --refresh-env` replaces it. If that fails, fall back to the plugin host's env and say so in `doctor`.
- `bb infisical doctor --refresh-env` re-captures it.
- Remove `INFISICAL_*` and bb-internal variables before adding secrets. Read `@get-bb/plugin-sdk` `experimental_sanitizeInheritedChildProcessEnv` first and use it if it fits.
- Child env = `{ ...base, ...secrets }`.

### 6.5 Masking (R§8)

- For each secret value with at least 4 characters, build these variants (deduplicated, each at least 4 characters):
  - raw and trimmed
  - each trimmed, non-empty line of a multi-line value
  - `JSON.stringify(v).slice(1, -1)`
  - `encodeURIComponent(v)`
  - base64 and base64url at byte offsets 0, 1 and 2, with padding and the trailing partial character removed
  - lowercase hex
- Values under 4 characters are not masked; `run` prints a one-line warning naming the key.
- Use one global `RegExp` that joins the escaped variants longest first, built once per secret set and rebuilt only when an ETag changes. Each match becomes `[infisical:KEY]`.
- Apply masking to the complete decoded stdout and stderr, and to the plugin's own messages, before any truncation.

### 6.6 Running commands (R§9)

- `spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })`, with no shell. Prefer `experimental_spawnHostProcess` from `@get-bb/plugin-sdk/process` if it accepts these options.
- `cwd` = `ctx.cwd`, and otherwise the thread's environment path.
- **Machine check:** resolve the thread's host (`ctx.threadId` → `bb.sdk.threads.get` → environment → `hostId`). If it is not the bb server's own machine, refuse with: "`run` only works for threads on <server machine>. Turn on autoInject for this identity, or run the thread on <server machine>."
- **Timeout:** `--timeout` (duration, default `10m`). On timeout or `ctx.signal` abort: `SIGTERM` to `-pid`, after 5 s `SIGKILL` to `-pid`. After `exit`, destroy the stdio streams if `close` hasn't come within 2 s.
- **Exit code:** the child's code, or `128 + signo` for a signal; `124` for a timeout, with a masked note on stderr.
- **Output cap:** 8 MiB per stream in memory. When it's exceeded, keep the head and tail, mask, then cut with a `[… N bytes truncated …]` marker. The combined result must stay under `PLUGIN_CLI_OUTPUT_MAX_BYTES`.

### 6.7 Audit log

- Append JSON lines to `run-log.jsonl` in the plugin data directory: `{ time, threadId, projectId, command: "run" | "get" | "git-credential", identities, argv0, exitCode }`.
- Never values, never the full argument list.

## 7. Agent surface

All commands are built with `defineCli` (help at every level, `--json` error envelope, aliases for likely guesses).

### 7.1 `bb infisical run [--identity <name>]… [--timeout <dur>] -- <cmd> [args…]`

Runs the command as in §6.6 with the merged secrets as env vars, waits for it to finish, and returns masked stdout and stderr and the exit code. Long-running processes (dev servers) are out of scope; the help text says so.

### 7.2 `bb infisical get <NAME> [--identity <name>]`

Prints the value of one key to stdout, unmasked. Refused for identities with `readable: false`, with a message that the identity is run-only. Same merge and conflict rules as §5.

### 7.3 `bb infisical list [--identity <name>] [--json]`

Shows applicable identities with scope, project/env/path, readable and autoInject flags, and their converted key names and original-name aliases. Also shows skipped keys with the reason. Never values.

### 7.4 `bb infisical git-credential <get|store|erase>`

- A git credential helper. `store` and `erase` are no-ops. For `get`, it reads git's `key=value` lines (`protocol`, `host`, `path`) and matches `host/owner` (the first segment of `path`) against the applicable identities' `gitMappings`.
  - On a match: print `username=<username>` and `password=<value of key>`.
  - Otherwise: print `quit=1`, so git doesn't prompt.
- `readable: false` does not block the helper, since the value goes to git, not the agent.
- Agents receive command-scope git config in env, never user files. For each applicable host/owner prefix, contribute two config pairs: empty helper reset, then `!f() { cat >/dev/null; test "$1" = get || exit 0; exec "${BB_CLI:-bb}" infisical git-credential get --protocol https --host '<host>' --path '<owner>'; }; f`. Shell-quote arguments and URL-encode owner in config keys; reject unsafe URL/wildcard/control syntax. No useHttpPath or wrapper file is required. --path accepts just the owner. Owner matching is case-sensitive; host matching is case-insensitive.
- `bb infisical run -- git …` supplies the same appended environment on the server host without the provider limit. Normal other-owner/helper behavior remains intact; store/erase produce no output and never forward tokens to personal helpers.
- Retire `doctor --install-git-helper`. Keep `doctor --uninstall-git-helper` to remove exact old wrapper entries (generic, host and per-owner) plus marked resets and useHttpPath additions, preserving unrelated values. Doctor reports legacy entries and cleanup guidance. Ambiguous global useHttpPath values remain.
- Doctor checks server git >=2.31, warns about captured git config and relevant Codex shell_environment_policy exclusions. Remote owner case comparisons across enrolled worktrees are not performed; docs require matching remote casing. SSH and bb UI git operations are not covered.
- Works for threads on any machine, because only text crosses the bb CLI.

### 7.5 `bb infisical doctor [--refresh-env] [--uninstall-git-helper] [--json]`

Reports one line per item:
- reachability and TLS of each identity's `siteUrl`
- whether v4 is present
- per identity: sign-in, each folder and its key count (zero warns about subfolders), expiry or never expires, skipped keys; a summary counts identities/failures/warnings. JSON returns `{ok, checks: [{identity?, check, status, detail}]}`.
- whether the base env was captured

Exits non-zero if any check fails.

### 7.6 Auto-inject

- `bb.providers.experimental_contributeEnv` for every installed agent provider id (at least `claude-code`, `codex`, `pi`, and the ACP provider(s)). `claude-code`, `codex` and `pi` are registered during setup; other ids come from `sdk.providers.catalog()`, which setup must not await (during server boot bb answers it only after every plugin has loaded, so awaiting it exceeds bb's 30 s load timeout). They are registered when the catalog answers, which is shortly after boot. Plugin setup must finish without waiting on any `bb.sdk` call that bb answers only after plugin loading. Resolve the identities for `context.projectId` with `autoInject: true` and return their merged secrets.
- Constraints:
  - at most 32 entries per command (`PLUGIN_PROVIDER_ENV_MAX_ENTRIES`)
  - names must match `[A-Z_][A-Z0-9_]*`
  - 5 s resolver timeout
  - values appear in plain text in the `provider.env-resolved` timeline event
- If over 32, inject the first 32 in merge order and warn in `doctor` and `list`.
- Convert every name using §6.3 before auto-inject. All non-protected, nonempty converted names are eligible; lowercase and punctuation no longer cause a skip.
- When `context.threadId` is null (model listing), contribute nothing.
- On failure, skip that identity, log a warning and send at most one push notification per identity per hour. Never throw.

- Independently of autoInject, thread-applicable git mappings contribute nonsecret helper config to every existing provider resolver. With no thread, contribute no git config. Preserve captured COUNT/KEY/VALUE pairs and append indices; warn for existing or malformed config. Keep secret order and limit; the **entire** git env must fit in the remaining 32 entries or contribute none. Cost is 4 env variables per prefix, plus COUNT and GIT_TERMINAL_PROMPT=0, plus copied existing pairs. Report omissions in doctor/list/Settings. Run uses the same builder without this cap. GIT_TERMINAL_PROMPT=0 applies only to these child processes, based on research E3/E12.

### 7.7 Agent instructions and skill

- `bb.agents.contributeInstructions` adds a short note only when at least one identity applies to the thread's project:
  - use `bb infisical run -- <cmd>` for commands needing credentials
  - `bb infisical list` shows what exists
  - never paste values into files, commits, PRs or messages
  - never ask the user to paste secrets
- `skills/infisical/SKILL.md` covers every command, the masking token format, the `gh` pattern (`bb infisical run -- gh …`, since `gh` reads `GITHUB_TOKEN`), what masking does not protect against, and what to tell the user when something is missing: the key, the folder and which identity should hold it.

## 8. Client Secret expiry

- Never is the default and stores `clientSecretExpiresAt: null`; it has no expiry reminders and is shown as “never expires” in CLI output and “No expiry” in Settings. Null expiry never labels a sign-in failure as expired. A daily schedule checks non-null `clientSecretExpiresAt`. It sends a bb push notification 14 days before and on the day ("Infisical identity <name> client secret expires on <date>; run `bb infisical identity update <name>`").
- Look up the push-notification plugin API for sending from another plugin.
- After expiry, sign-in errors name the identity and point to `identity update`.

## 9. Errors (all commands)

- Every error names the identity and states the next step, e.g. "identity `ci-agents` could not sign in (401). Ask the user to run `bb infisical identity update ci-agents`." When Infisical’s fixed message identifies the cause, the status carries it: `(401, locked)`, `(401, invalid)`, `(401, expired)`, `(401, usage_limit)`, `(429, busy)`.
- No error message, log line or `--json` envelope contains a secret value or Client Secret.

## 10. Out of scope for v1

- `.env` export
- MCP tools
- streaming output or long-running processes
- `run` for threads on enrolled machines
- an offline fallback
- an Infisical SDK, CLI or Agent daemon
- webhooks or event subscriptions
- trusted-IP setup
- marketplace submission

## 11. Recommended Infisical-side setup (README)

Per machine identity:
- Universal Auth with the access token lifetime set to a few hours and the use limit `0`
- Match the expiry to the actual Infisical Client Secret TTL. TTL 0 corresponds to Never; a finite TTL requires the matching date.
- no trusted-IP restriction
- the narrowest role that can read the folder

Keep work and personal secrets in separate orgs with separate identities, and set `readable: false` on work identities.

## 12. Build and tests

- Built test-first from this spec.
- Unit tests run against an in-process fake Infisical HTTP server (login, v4 list with imports, ETag/304, 401, 404, timeouts).
- One optional live test against a dedicated test identity in Infisical. It is skipped when `INFISICAL_LIVE_TEST_*` isn't configured.

### Acceptance criteria

1. With one global and one project identity, `run -- printenv KEY` prints `[infisical:KEY]` and exit code 0, and the project value overrides the global one.
2. Two project identities with the same key → error naming both, unless `--identity` picks one.
3. Masking catches raw, multi-line, JSON-escaped, URL-encoded, base64 (offsets 0, 1 and 2, std and url-safe) and hex forms, before truncation. A 3-character value is not masked and produces a warning.
4. The second run with no secret change sends `If-None-Match` and gets `304`. A changed secret shows up on the next run.
5. Concurrent runs for one identity trigger exactly one sign-in. A `401` triggers one re-sign-in and a retry.
6. A timeout kills the whole process group (a test with `sh -c 'sleep 100 & sleep 100'`) and returns `124`.
7. `run` for a thread on another machine is refused with the §6.6 message. `get`, `list` and `git-credential` work there.
8. `get` is refused for `readable: false`. `autoInject: true` with `readable: false` can't be saved.
9. `git-credential get` returns the mapped username and token for a mapped `host/owner`, and `quit=1` otherwise.
10. Auto-inject returns at most 32 valid entries, never throws, and returns nothing for model listing.
11. The identities file is `0600`, and no log, error, `--json` output or form description contains a value or Client Secret (a test greps all output for the fixture secrets).
12. Empty/all-underscore converted names and protected names after conversion (`path` → `PATH`, `ld.preload` → `LD_PRELOAD`) are skipped with warnings.
13. `doctor` reports reachability, v4 support, per-identity sign-in and expiry days, and exits non-zero on failure.
14. An identity with `secretPaths: ["/a", "/b/**"]` gets keys from `/a`, `/b` and `/b/c`; each folder sends its own `If-None-Match`; the same key in `/a` and `/b/c` is an error naming the identity, the key and both folders; an identity stored with the old `secretPath` loads as a one-entry list.

15. Conversion examples in §6.3 work in run env, auto-inject and masking labels. Normalized collisions in a folder, across folders and across same-scope identities fail with original-name and provenance diagnostics; global→project overrides remain valid. get, key filters and git mapping keys accept original and converted spellings. Saved-scope name discovery never expands a stored-secret draft check beyond status/counts.

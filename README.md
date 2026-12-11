# Infisical for bb

A [bb](https://getbb.app) plugin that gives coding agents centrally managed
access to secrets in [Infisical](https://infisical.com), Infisical Cloud or
self-hosted, through Universal Auth machine identities that you add. Agents run
commands with secrets in their environment and see masked output; they never
manage identities themselves. The design is in [docs/spec.md](docs/spec.md).

## Install

```sh
bb plugin install 'git:https://github.com/hayes0724/bb-plugin-infisical.git@^1.3.0'
```

The semver range selects compatible version tags; use `@1.3.0` to pin one release.
Requires Infisical ≥ v0.150.0 (the `GET /api/v4/secrets` route).

## Identities

Each identity has its own Infisical site URL, so identities can sign in to
different Infisical servers. The only setting, `siteUrl` (default
`https://app.infisical.com`), prefills the site URL of new identities; changing
it doesn't move existing ones. Identities saved before v1.3 get the setting's
value once, on first load. Changing an identity's site URL requires typing its
Client Secret again: a stored secret is only ever sent to the site it was saved for.

Use `bb infisical identity add` from a thread to open the identity form; only you
can submit it.
Add folder rows, for example `/gitea`, `/github`, and `/apis/**`.
A trailing `/**` includes every subfolder. Paths must start with `/`; duplicate
or overlapping entries (such as `/apis/**` and `/apis/plane`) are rejected.
Test connection checks login and folder access. Save checks changed inputs, then validates on the server before writing. Failed saves reopen the form with the Client Secret blank.
Updates prefill existing paths and can leave the Client Secret blank to retain
it. Names are read-only on Edit. Never is the default expiry; use it only when Infisical’s Client Secret TTL is 0. Removal also requires a submitted form.
Settings → Infisical shows connection status, identities and recent use. Add, Edit and Remove let you choose a recent thread for the form, or copy its command. No new thread is created. Draft checks using a stored secret return counts only; checks using a freshly typed secret may show names and aliases. Saved-configuration reads in list, identity list and Settings may show key names. No check returns values. Infisical locks an identity for 5 minutes after 3 failed sign-ins, so after a refused sign-in the plugin pauses that Client Secret for 5 minutes and every secret for that Client ID for 35 seconds (60 seconds after a 429). The pause covers Settings, the form, `run`, `get`, `list`, `doctor` and auto-inject, which skips a paused identity quietly. A locked identity shows Locked with the time left.

Run `bb infisical --help` for commands and per-command help.

```sh
bb infisical list
bb infisical run -- gh auth status
bb infisical run --identity personal --timeout 30s -- printenv GITHUB_TOKEN
bb infisical doctor
```

Masking guards against accidental leakage. It is not a boundary against a
malicious agent; a determined agent can transform a value to bypass masking.
Values an agent sees reach its model provider, so check your providers' data
retention and training settings. Keep values
out of source, commits, PRs and messages. `get` deliberately returns readable
values, and git's helper returns a password to git. Auto-inject is opt-in and its
values appear in plain text in bb's `provider.env-resolved` timeline event.

Identities live only in a server-local atomic 0600 JSON file under bb's plugin
data directory. Tokens, secret bodies, ETags and login-shell environment remain
in memory. Each use revalidates each path entry's own ETag; requests run in
parallel and an unavailable server fails closed. Old single-`secretPath` records
load as `secretPaths: [secretPath]` and adopt the new shape on their next save.
`identity list` and `list` show `secretPaths`; `doctor` names each folder's result.

All secret names become UPPER_SNAKE for commands and auto-inject: `github-deploy-pat` → `GITHUB_DEPLOY_PAT`, `plane` → `PLANE`, `gitea.url` → `GITEA_URL`. Masking labels use that spelling too. `get`, key filters and git mappings accept either spelling. Lists and checks show both names where they differ. Collisions after conversion fail with both original names and their folders/identities; project values still override global values. Protected names are checked after conversion, and empty/all-underscore names are skipped with a warning.

Within each folder, own secrets override imports and the last import wins.
A key appearing in two folders of one identity, including recursive subfolders,
is an error naming the identity, key and both folders. Rename a key in Infisical
to resolve it; `--identity` cannot resolve a conflict inside one identity.

Audit records contain command type, identity names, context IDs, executable
basename and exit code. They contain neither secret values nor argument lists.

Configure each Infisical machine identity with Universal Auth, an access token
lifetime of a few hours, use limit 0, a Client Secret TTL matching the expiry chosen in bb, no trusted-IP
restriction, and the narrowest folder-read role. Keep work and personal secrets
in separate organizations and identities; use `readable: false` for work
identities. Work identities can run commands and supply git passwords but cannot
use `get` or auto-inject. The API requires Infisical ≥ v0.150.0.

`run` executes short commands on the bb server with a captured login-shell base
environment. It strips Infisical and bb internals, filters dangerous secret key
names, masks output and caps each stream at 8 MiB. It terminates the process
group on timeout or disconnect. Use auto-inject for threads on enrolled hosts.
Provider resolution has a five-second budget and at most 32 uppercase names.

Agents use git normally. For each applicable HTTPS host/owner mapping,
Infisical contributes per-process `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/
`GIT_CONFIG_VALUE_n` to every supported agent provider, independent of autoInject.
Each prefix resets the normal helper chain and uses an inline helper that calls
bb for the token. No credentials, wrapper files, useHttpPath settings or user
config are written. Other owners and GitHub keep their normal helper chains.
For providers that filter environment variables, use `bb infisical run -- git …`
on the bb server host; run has no provider entry limit.

Captured config pairs are preserved and our pairs appended. Secrets keep their
existing order and first-32 limit. The shared provider budget counts actual env
variables: 4 per mapping plus COUNT and GIT_TERMINAL_PROMPT, plus copied base
pairs. If the complete git set does not fit alongside secrets, none of it is
contributed. Doctor, list and Settings warn; use the run fallback. Terminal
prompts are disabled only in agent/run processes (research E3/E12).

`doctor --install-git-helper` is retired. `doctor --uninstall-git-helper` removes
exactly our earlier generic, host-level and owner-prefix helper entries and their
marked reset/useHttpPath values on the invoking host. Doctor reports leftovers
and cleanup guidance. Ambiguous old global useHttpPath values are preserved.

Git >=2.31 is required on every agent host; doctor checks the server version.
Owner case must exactly match the remote URL: `Team` and `team` differ. Remote
case checks are not automatic across enrolled worktrees; compare `git remote -v`
with identity mappings. SSH and bb UI git operations are outside this mechanism.
Codex shell_environment_policy exclusions such as `*KEY*` can leave COUNT but
strip KEY entries; doctor conservatively flags relevant server config. The
installed Codex provider explicitly sets contributed shell env, but verify each
provider after install with an agent running `git config --get-regexp credential`
and checking GIT_CONFIG_COUNT/KEY presence (no token output). Shell profiles may
still change the environment. See docs/research/git-credentials.md for the
source inspection behind this design and the checks that remain open.

Daily expiry reminders use `bb.background.schedule` at 09:00 server-local time
and the push-notifications plugin's `notifications.send` RPC. Failed auto-inject
sends at most one notification per identity per hour. Push delivery requires
that plugin and an enabled channel. `claude-code`, `codex` and `pi` get
auto-inject as soon as the plugin loads. Other provider IDs (ACP providers) are
discovered from the SDK's installed catalog in the background, which on a fresh
server start answers only after all plugins have loaded; reload after
installing a provider.

`npm test` runs local fake-HTTP and SDK harness tests. `npm run build` checks
TypeScript and creates server, form and host bundles. Optional live tests require
`INFISICAL_LIVE_TEST_SITE_URL`, `CLIENT_ID`, `CLIENT_SECRET`, `PROJECT_ID`, and
`ENVIRONMENT` (each with the same `INFISICAL_LIVE_TEST_` prefix); `PATH` is
optional. Use a dedicated test identity. No live credentials are needed for the
offline suite.

## Releasing

Tags `vX.Y.Z` match package.json exactly and are immutable: never move a tag.
From a clean main branch in sync with origin, run `npm run release -- patch`
(or minor/major). This runs tests and the build, bumps package/lock versions,
promotes Unreleased notes with today's UTC date, commits `Release vX.Y.Z`,
creates an annotated tag, atomically pushes main plus the tag, and creates the
GitHub release from that version's changelog section with the GitHub CLI (`gh`
must be signed in). Preview with `npm run release -- patch --dry-run`; dry-run
performs no writes or network calls. To publish an existing tag, use
`npm run release:publish -- vX.Y.Z` (also supports `--dry-run`). If publication
fails after the push, retry only release:publish.

## License

[MIT](LICENSE)

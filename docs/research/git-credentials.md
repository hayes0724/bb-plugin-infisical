# Giving agent git a credential without changing the user's git

Research date 2026-11-21. Question: how can the `infisical` bb plugin give agents the mapped token for `host/owner` when they run git, without changing how the user's own git, keychain and `gh` behave?

## Sources (pinned)

| Source | Pin |
|---|---|
| git docs and source | tag [`v2.54.0`](https://github.com/git/git/tree/v2.54.0) (tag object `0b13e48`). Abbreviated `G:` below = `https://github.com/git/git/blob/v2.54.0/` |
| Local git used for the tests | `git version 2.54.0 (Apple Git-157)`, macOS (Darwin 27.2.0) |
| actions/checkout | [`v7.0.1`](https://github.com/actions/checkout/tree/v7.0.1) (released 2026-07-20) |
| Gitea | [`v28.4.0`](https://github.com/go-gitea/gitea/tree/v28.4.0) (latest release on 2026-11-21; the version running at git.example.com was **not** checked) |
| GitHub CLI | [`v2.105.0`](https://github.com/cli/cli/tree/v2.105.0) |
| Git Credential Manager | [`v3.0.2`](https://github.com/git-ecosystem/git-credential-manager/tree/v3.0.2) |
| VS Code | [`1.147.0`](https://github.com/microsoft/vscode/tree/1.147.0) |
| bb Plugin SDK | `node_modules/@get-bb/plugin-sdk` installed in this repo (`dist/internal/host-policy.js`) |

---

## Recommendation

**Deliver git config to agent processes as command-scope config in the environment (`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>`) through `bb.providers.experimental_contributeEnv`. Write nothing to `~/.gitconfig`, the keychain or `gh`.**

- Contribute two config pairs for each mapped prefix `<host>/<owner>` that applies to the thread's project: an empty `helper` to reset the chain, then an inline helper. The helper names the prefix itself, so it needs no wrapper file, no `useHttpPath` and no stdin parsing. For mappings `git.example.com/work` and `git.example.com/other`:

  ```sh
  GIT_CONFIG_COUNT=4
  GIT_CONFIG_KEY_0=credential.https://git.example.com/work.helper
  GIT_CONFIG_VALUE_0=
  GIT_CONFIG_KEY_1=credential.https://git.example.com/work.helper
  GIT_CONFIG_VALUE_1=!f() { cat >/dev/null; test "$1" = get || exit 0; exec "${BB_CLI:-bb}" infisical git-credential get --protocol https --host git.example.com --path work; }; f
  GIT_CONFIG_KEY_2=credential.https://git.example.com/other.helper
  GIT_CONFIG_VALUE_2=
  GIT_CONFIG_KEY_3=credential.https://git.example.com/other.helper
  GIT_CONFIG_VALUE_3=!f() { cat >/dev/null; test "$1" = get || exit 0; exec "${BB_CLI:-bb}" infisical git-credential get --protocol https --host git.example.com --path other; }; f
  ```

  - `--path <owner>` works with the existing §7.4 command, because the server matches on the first path segment. Ports go into `--host` and the section URL (`https://host:3000/owner`).
- **Why this meets R1 and R3.** Only processes that bb starts for an agent provider carry the variables. The user's terminals, IDE and `gh` never see them.
  - Command scope is read after the system, global, local and worktree files ([G: git-config.adoc#L413-L445](https://github.com/git/git/blob/v2.54.0/Documentation/git-config.adoc#L413-L445)), so the empty `helper` clears osxkeychain, the gh entries and Apple's built-in osxkeychain line for that prefix only.
  - Tested below: unmapped owners and github.com run the user's normal helpers exactly as before (E2, E11).
  - The reset also means osxkeychain never receives `store` or `erase` with the agent token (E4, E12).
- **Why this meets R2.** It applies automatically to every git command the agent runs, including `push`, submodules and git started by other tools. `GIT_CONFIG_COUNT` survives into submodule environments ([G: run-command.c#L1979-L1988](https://github.com/git/git/blob/v2.54.0/run-command.c#L1979-L1988)).
- **Why this meets R4.** The timeline only shows the helper snippet and the prefix. The token travels from the bb CLI's stdout to git's stdin and then into the HTTP `Authorization` header. `GIT_TRACE` prints the helper command but not its output (E12), and `GIT_TRACE_CURL` redacts the header (E10).
- **Why this meets R5.** Nothing is installed on the host, so it works the same on enrolled Linux machines. It needs git ≥ 2.31 there (see below) and `bb` on `PATH` or `$BB_CLI`.
- **Why this meets R6.** There is nothing to install. Uninstall means the resolver stops contributing the variables. It is idempotent because the resolver computes the list every time.
- **Plugin changes this implies (not made here):**
  - Retire `doctor --install-git-helper`. Keep `--uninstall-git-helper` to clean up old installs.
  - In `doctor`, warn when:
    - the captured base env already has `GIT_CONFIG_COUNT` or `GIT_CONFIG_PARAMETERS`
    - a host's git is older than 2.31
    - a Codex `shell_environment_policy` would strip `*KEY*` names (see Q2)
  - Budget the git entries (2N+1) inside the 32-entry limit before the secrets.
- **Known gaps:**
  - The path match is case-sensitive. A remote spelled `…/Work/…` falls through to the user's chain, so the agent would silently use the user's keychain login.
  - SSH remotes are not covered.
  - Git that bb itself runs outside the provider process (UI push or merge) is not covered. This is unverified.

**Fallback: the same env, delivered per command by `bb infisical run -- git …`.**

- `bb infisical run` spawns the child with an env it controls. Add the same `GIT_CONFIG_*` pairs there (or `git -c` arguments), and add `GIT_TERMINAL_PROMPT=0`.
- It meets R1, R3, R4, R5 and R6. It loses R2's "automatic": agents must wrap `git push`/`fetch`. The skill already teaches the `bb infisical run -- gh …` pattern.
- Use it when `contributeEnv` is unavailable for a provider, or the 32-entry budget is exhausted.
- Last resort, accepting an R1 break for mapped owners only: the path-scoped `~/.gitconfig` sections in the current spec §7.4. The user's own git under a mapped owner would then use the agent token, and his keychain item for that owner would no longer be consulted.

---

## Comparison

✅ meets, ⚠️ partly or with caveats, ❌ fails. "E#" refers to the experiments in [Empirical results](#empirical-results-git-2540-apple-git-157).

| # | Approach | R1 user setup unchanged | R2 automatic incl. push | R3 unmapped = user setup | R4 token off disk/remotes/logs/timeline | R5 bb constraints, Linux | R6 install/uninstall |
|---|---|---|---|---|---|---|---|
| A | **Env command-scope config, per-prefix reset + inline helper** (recommended) | ✅ only agent processes get it (E2) | ✅ incl. submodules; ⚠️ path case (E2), SSH, bb-UI git | ✅ (E2, E11) | ✅ (E10, E12) | ✅ no host files; ⚠️ git ≥ 2.31; 2N+1 of 32 entries | ✅ nothing installed |
| B | Same config via `bb infisical run -- git …` | ✅ | ❌ per-command wrapping | ✅ | ✅ | ✅ | ✅ |
| C | Path-scoped `[credential "https://host/owner"]` reset + helper in `~/.gitconfig` (spec §7.4) | ❌ for mapped owners: the user's git uses the agent token | ✅ | ✅ (E5) | ✅ | ⚠️ per-host install by a host entry; mappings must be re-synced | ⚠️ edits the user file; ownership markers needed |
| D | Host-level section with `useHttpPath=true` (the original bug) | ❌ | ✅ | ❌ osxkeychain lookup becomes path-specific and the chain ends in `quit=1` (E6) | ✅ | ⚠️ | ⚠️ |
| E | `includeIf "gitdir:<bb worktrees>/"` in `~/.gitconfig` | ⚠️ the user's own commands inside agent worktrees get the token | ❌ threads in a *Project checkout* environment (like this one) are not covered | ✅ (E8) | ✅ | ⚠️ needs the include line on each host | ⚠️ one global edit |
| F | `includeIf "hasconfig:remote.*.url:https://host/owner/**"` in `~/.gitconfig` | ❌ every repo of the user's with such a remote gets it | ✅ | ⚠️ also applies to *other* URLs fetched from such a repo, but only for mapped prefixes (E7) | ✅ | ⚠️ | ⚠️ |
| G | `GIT_CONFIG_GLOBAL` → generated file that `include`s `~/.gitconfig` and `$XDG_CONFIG_HOME/git/config`, then our sections | ✅ | ✅ | ✅ if both global files are included | ✅ | ⚠️ needs a file per host and project | ⚠️ agents' `git config --global` writes go to the generated file |
| H | Separate `HOME`/`XDG_CONFIG_HOME` for agents | ✅ | ✅ | ❌ unmapped owners lose the user's config, `gh` login, `~/.ssh` | ✅ | ⚠️ breaks many tools | ⚠️ |
| I | `http.<url>.extraHeader: Authorization: …` in env/config | ✅ if env-only | ✅ if env (contributeEnv) | ✅ (E9) | ❌ token in env → timeline, `ps eww`, child processes; on disk if in a file | ✅ | ✅ |
| J | `url.<base>.insteadOf` / token in remote URL | ⚠️ | ✅ | ✅ | ❌ token stored in `.git/config`, visible in `git remote -v` (E10) | ✅ | ⚠️ |
| K | `GIT_ASKPASS` only | ✅ | ❌ askpass runs only after helpers yield nothing; the user's host-level keychain item answers first, so agents use **the user's** login | ✅ | ✅ | ✅ | ✅ |
| L | SSH: deploy keys or per-identity keys, `GIT_SSH_COMMAND`, dedicated ssh-agent | ⚠️ | ⚠️ needs SSH remotes or `pushInsteadOf`; Gitea deploy keys are per repo, not per owner | ✅ | ⚠️ private key on disk or in an agent | ⚠️ | ❌ heavy |
| M | Username-in-URL + separate keychain items (GCM "multiple users" pattern) | ⚠️ writes the user's keychain | ⚠️ remotes must be rewritten | ✅ | ❌ token persisted in the keychain | ❌ macOS-specific | ❌ |

---

## Q1. Git credential helper semantics

### Where helpers come from, and in which order

- **Config read order.** Files are read system → global (`$XDG_CONFIG_HOME/git/config`, then `~/.gitconfig`) → local `$GIT_DIR/config` → worktree. The "last value found taking precedence", and for multi-valued keys "all values of a key from all files will be used" ([G: git-config.adoc#L369-L403](https://github.com/git/git/blob/v2.54.0/Documentation/git-config.adoc#L369-L403)).
- **Command scope.** `GIT_CONFIG_{COUNT,KEY,VALUE}` and `-c` form the *command* scope ([#L413-L445](https://github.com/git/git/blob/v2.54.0/Documentation/git-config.adoc#L413-L445)). Env pairs "override values in configuration files, but will be overridden by any explicit options passed via `git -c`" ([#L482-L495](https://github.com/git/git/blob/v2.54.0/Documentation/git-config.adoc#L482-L495)). Tested: env < `-c` (E1, last block).
- **Includes.** `include.path` / `includeIf.*.path` insert the file "as if they had been found at the location of the include directive" ([G: config.adoc#L85-L103](https://github.com/git/git/blob/v2.54.0/Documentation/config.adoc#L85-L103)).
- **Apple Git adds a scope before system.** It reads `/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig`, which contains `credential.helper=osxkeychain` and shows as scope `unknown` in `git config --show-scope`. *Empirical; Apple-specific, not in upstream docs.*
  - `GIT_CONFIG_SYSTEM=/dev/null` does **not** disable it. `GIT_CONFIG_NOSYSTEM=1` does (E0).
  - A later empty `helper` clears it like any other (E12).
  - This is most likely the "system config" `osxkeychain` in the user's setup.
- **All matching sections apply, not just the most specific.**
  - Credential config uses `urlmatch` with `select_all`. Every `credential.*` and every matching `credential.<url>.*` entry is fed to the callback in config order ([G: credential.c#L150-L154](https://github.com/git/git/blob/v2.54.0/credential.c#L150-L154), [#L172-L210](https://github.com/git/git/blob/v2.54.0/credential.c#L172-L210)).
  - So a host section and an owner section both contribute, in file order.
  - Contrast `http.<url>.*`, where a longer path match takes precedence ([G: config/http.adoc#L369-L415](https://github.com/git/git/blob/v2.54.0/Documentation/config/http.adoc#L369-L415)).
- **Empty value resets.** "If `credential.helper` is configured to the empty string, this resets the helper list to empty" ([G: gitcredentials.adoc#L194-L202](https://github.com/git/git/blob/v2.54.0/Documentation/gitcredentials.adoc#L194-L202)). The code calls `string_list_clear` on an empty value ([credential.c#L119-L123](https://github.com/git/git/blob/v2.54.0/credential.c#L119-L123)).
  - Because of `select_all`, an empty `helper` inside a URL-scoped section clears *every* helper collected so far for URLs that match that section, including the global plain `credential.helper`. That is why a path-scoped reset only cuts the chain for that owner (E2).
- **Order of calls.** `credential_fill` tries each helper in order. It stops at the first that yields username + password (or `credential`). If a helper set `quit`, it dies with "credential helper '…' told us to quit". Otherwise, after all helpers, it prompts ([credential.c#L504-L545](https://github.com/git/git/blob/v2.54.0/credential.c#L504-L545)).
- **`store` and `erase` go to every helper.** On success `credential_approve` sends `store` to **every** helper in the chain. On an auth failure `credential_reject` sends `erase` to every helper ([#L547-L580](https://github.com/git/git/blob/v2.54.0/credential.c#L547-L580)). This is how an appended agent helper leaks its token into the keychain (E4).
- **How a helper string runs.** A leading `!` means a shell snippet. An absolute path runs verbatim. Anything else becomes `git credential-<name>`. Git then appends `get|store|erase` and runs the result through the shell ([gitcredentials.adoc#L230-L245](https://github.com/git/git/blob/v2.54.0/Documentation/gitcredentials.adoc#L230-L245); [credential.c#L484-L498](https://github.com/git/git/blob/v2.54.0/credential.c#L484-L498)).

### URL matching for `credential.<url>.*`

- **Docs.**
  - Protocol and host must match exactly. Path, if present in the pattern, "must match as a prefix path", and `https://example.com/bar` does not match `…/barry/repo.git`. Wildcards work "as with the `http.<URL>.*` options" ([gitcredentials.adoc#L136-L172](https://github.com/git/git/blob/v2.54.0/Documentation/gitcredentials.adoc#L136-L172)).
  - The http rules: `*` matches one host label (`https://*.example.com/` matches `foo.example.com` but not `foo.bar.example.com`). Omitted ports are normalised to the scheme default. The path matches on `/` boundaries. A username in the key must match, and a key without one matches any ([config/http.adoc#L369-L415](https://github.com/git/git/blob/v2.54.0/Documentation/config/http.adoc#L369-L415)).
  - The gitcredentials example sentence swaps "context" and "pattern"; behaviour follows the http rules (E2).
- **Section matching uses the path even with `useHttpPath` off.** The match uses the context URL formatted *with* the path ([credential.c#L223-L239](https://github.com/git/git/blob/v2.54.0/credential.c#L223-L239)). Only afterwards, if `useHttpPath` is false, is the path dropped before helpers are called ([#L205-L208](https://github.com/git/git/blob/v2.54.0/credential.c#L205-L208)). So path-scoped sections work without `useHttpPath`. `useHttpPath` only controls whether helpers *receive* `path=` ([gitcredentials.adoc#L208-L215](https://github.com/git/git/blob/v2.54.0/Documentation/gitcredentials.adoc#L208-L215)).
- **Tested (E2):**

  | URL shape | Matches `/work` section? |
  |---|---|
  | `…/work/r.git` | yes |
  | `…/workers/r.git` | no |
  | `…/Work/r.git` | **no** (path is case-sensitive) |
  | `GIT.EXAMPLE.TEST/work/…` | yes (host is case-insensitive) |
  | `:443/work/…` | yes |
  | `user@…/work/…` | yes |
  | `https://*.example.test` vs `git.example.test` | yes |

  - Helpers receive the host **as written** (`GIT.EXAMPLE.TEST`, `git.example.test:443`), so a helper that matches on `host` must normalise. The recommended helper avoids this by embedding the prefix.

### `quit=1`

- "If a helper outputs a `quit` attribute with a value of `true` or `1`, no further helpers will be consulted, nor will the user be prompted (if no credential has been provided, the operation will then fail)" ([gitcredentials.adoc#L314-L316](https://github.com/git/git/blob/v2.54.0/Documentation/gitcredentials.adoc#L314-L316); [credential.c#L536-L539](https://github.com/git/git/blob/v2.54.0/credential.c#L536-L539)).
- A helper that can be reached for URLs it does not own must therefore print **nothing** for them, never `quit=1`. Or it must only be reachable for owned prefixes, which is the recommended design.

### osxkeychain

- **What it stores and queries.** It builds its query/attribute dictionary from `kSecAttrServer`=host, `kSecAttrAccount`=username, `kSecAttrPath`=path, `kSecAttrPort`, `kSecAttrProtocol`. Null attributes are omitted ([osxkeychain.c#L52-L88](https://github.com/git/git/blob/v2.54.0/contrib/credential/osxkeychain/git-credential-osxkeychain.c#L52-L88)).
  - With `useHttpPath` on, `path` is in the query and an item stored without a path no longer matches. That is the original failure. *Inferred from source and consistent with what happened; the real keychain was not used to demonstrate it.*
  - Without a path the query is host-level and finds the user's item for any repo on the host.
- **`store`** saves only complete credentials (protocol, host, username, password) ([#L337-L345](https://github.com/git/git/blob/v2.54.0/contrib/credential/osxkeychain/git-credential-osxkeychain.c#L336-L345)).
- **`erase`** needs protocol + host. When git passes a password, it deletes only items whose password matches ([#L239-L320](https://github.com/git/git/blob/v2.54.0/contrib/credential/osxkeychain/git-credential-osxkeychain.c#L239-L320)).
- Apple ships its own build. Apple Git-157's binary was not compared with upstream source.

### Newer protocol: `capability[]`, `authtype`, `credential`, `ephemeral`, `state[]`, `wwwauth[]`, `password_expiry_utc`

- **Capabilities.** `capability[]=authtype` lets a helper return `authtype` + `credential` (a pre-encoded Authorization value) and `ephemeral`. `capability[]=state` enables `state[]` and `continue`. Helpers must not send these unless git announced the capability ([git-credential.adoc#L186-L270](https://github.com/git/git/blob/v2.54.0/Documentation/git-credential.adoc#L186-L270)).
  - Git 2.54 sends `capability[]=authtype capability[]=state` and `wwwauth[]` to helpers (E9).
  - A helper returning `authtype=Bearer` + `credential=…` produced an `Authorization: Bearer` request (E9).
- **Version.** gh's source dates `authtype`/`ephemeral` to git 2.46 ([cli helper.go#L155-L169](https://github.com/cli/cli/blob/v2.105.0/pkg/cmd/auth/gitcredential/helper.go#L155-L169)). *Not cross-checked against git release notes.*
- **`wwwauth[]`** came in 2.41 ([RelNotes 2.41.0#L6-L7](https://github.com/git/git/blob/v2.54.0/Documentation/RelNotes/2.41.0.adoc#L6-L7)). **`password_expiry_utc`** came in 2.40 ([RelNotes 2.40.0#L74-L75](https://github.com/git/git/blob/v2.54.0/Documentation/RelNotes/2.40.0.adoc#L74-L75)). Expired passwords are cleared during `fill` ([credential.c#L522-L533](https://github.com/git/git/blob/v2.54.0/credential.c#L522-L533)).
- **Use for this plugin.** Return `ephemeral=1` via `authtype=Basic` so no caching helper stores the token. gh does exactly this for refreshable tokens ([helper.go#L169-L180](https://github.com/cli/cli/blob/v2.105.0/pkg/cmd/auth/gitcredential/helper.go#L169-L180)). It is unnecessary when the chain is reset to only our helper.

### Prompts: `credential.interactive`, `GIT_TERMINAL_PROMPT`, askpass

- **`credential.interactive=false`** stops git, and helpers that honour it, from asking for input ([config/credential.adoc#L12-L18](https://github.com/git/git/blob/v2.54.0/Documentation/config/credential.adoc#L12-L18)). Added in 2.47 ([RelNotes 2.47.0#L314-L319](https://github.com/git/git/blob/v2.54.0/Documentation/RelNotes/2.47.0.adoc#L314-L319)). Tested: "unable to get password from user" (E3).
- **`GIT_TERMINAL_PROMPT=0`**: "git will not prompt on the terminal" ([G: git.adoc#L758-L760](https://github.com/git/git/blob/v2.54.0/Documentation/git.adoc#L758-L760)). Tested: "terminal prompts disabled".
- **Askpass order** when no helper answers: `GIT_ASKPASS` → `core.askPass` → `SSH_ASKPASS` → terminal ([gitcredentials.adoc#L28-L42](https://github.com/git/git/blob/v2.54.0/Documentation/gitcredentials.adoc#L28-L42)).
- **`credential.<url>.username`** supplies a default username when the URL has none ([gitcredentials.adoc#L204-L206](https://github.com/git/git/blob/v2.54.0/Documentation/gitcredentials.adoc#L204-L206)). It is passed to helpers, so osxkeychain then queries that account (E3, "username config"). That is another way to accidentally make the user's keychain lookup miss.

### Failure modes that break existing helpers, and how to avoid each

| Failure | Mechanism | Avoid by |
|---|---|---|
| Host-wide `useHttpPath=true` | osxkeychain query gains `kSecAttrPath`, so the host-level item misses, git falls through to our helper, and `quit=1` aborts (E6) | Never set `useHttpPath` at host level. The recommended design doesn't need it at all |
| Appending our helper without a reset | osxkeychain (or gh) answers first with **the user's** credential, so the agent acts as the user. On success `store` writes the **agent token into the user's keychain** (E4) | Always put an empty `helper` before ours in the same scoped section |
| `quit=1` for URLs we don't own | Kills the whole chain, so later helpers never run | Only make our helper reachable for owned prefixes, or print nothing |
| `erase` on 401 | Every helper in the chain gets `erase` (credential.c#L565-L580). osxkeychain deletes items whose password matches | Keep the user's helpers out of the agent chain (reset) |
| Overlapping sections | `select_all` means host and owner sections both apply, ordered by file and scope | Put the reset in the latest scope (command scope wins over all files) |
| Case or spelling of the owner path | `Work` ≠ `work`, so the section misses and the agent silently uses the user's chain | Doctor warning; normalise remotes |
| `credential.<url>.username` set host-wide | Changes osxkeychain's account query | Don't set it at host level |
| Apple's hidden config | `osxkeychain` arrives from a file `GIT_CONFIG_SYSTEM` doesn't override | Reset in a later scope; test with `GIT_CONFIG_NOSYSTEM=1` |
| Broken env config | `GIT_CONFIG_COUNT` set but `GIT_CONFIG_KEY_<n>` missing makes **every** git command fail: "missing config key GIT_CONFIG_KEY_0" (E13). A relative `include.path` from the command line fails: "relative config includes must come from files" (E3) | Emit all pairs atomically; absolute paths only; doctor check |

---

## Q2. Giving a credential to agent git without editing `~/.gitconfig` or the keychain

### Per-process config: `GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`, `git -c`, `--config-env`

- **`GIT_CONFIG_COUNT`/`KEY_<n>`/`VALUE_<n>`**: documented, zero-indexed, part of the command scope. Env pairs lose to `-c` ([git-config.adoc#L482-L495](https://github.com/git/git/blob/v2.54.0/Documentation/git-config.adoc#L482-L495)).
  - Added in **git 2.31.0** ("Two new ways to feed configuration variable-value pairs via environment variables", [RelNotes 2.31.0#L127-L130](https://github.com/git/git/blob/v2.54.0/Documentation/RelNotes/2.31.0.adoc#L127-L130)).
  - Older git ignores it silently and falls back to that host's normal helpers. Debian 11 ships 2.30. *Distro versions are from memory, not verified.*
- **Propagation.** It is in `local_repo_env` ([environment.c#L109-L126](https://github.com/git/git/blob/v2.54.0/environment.c#L109-L126)), but `sanitize_repo_env` deliberately **keeps** `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_COUNT` for submodule and other-repo children ([run-command.c#L1979-L1994](https://github.com/git/git/blob/v2.54.0/run-command.c#L1979-L1994)). Child git started from an alias inherited it (E12).
- **`GIT_CONFIG_PARAMETERS`** is git's internal carrier for `-c` to child processes. It is not documented in git.adoc. One variable holds many pairs in the form `'key'='value'`, and it worked in E13. It would cost 1 contributed env entry instead of 2N+1, but because the format is undocumented it is only a budget fallback.
- **`git --config-env=<name>=<envvar>`** reads the value from an env var, which keeps secrets out of argv ([git.adoc#L89](https://github.com/git/git/blob/v2.54.0/Documentation/git.adoc#L89)). It is relevant only if a header value is ever passed on a command line.
- **`include.path` via env** works with an absolute or `~` path. A missing file is silently ignored (E3). A relative path is a hard error (E3). With an include, a single pair could point at a per-project file. That needs a file on every host, and a missing file silently falls back to the user's credentials, so inline pairs are preferred.

### `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`, separate `HOME`/`XDG_CONFIG_HOME`

- **`GIT_CONFIG_GLOBAL`** replaces *both* `~/.gitconfig` and `$XDG_CONFIG_HOME/git/config`. It can be `/dev/null` ([git.adoc#L762-L778](https://github.com/git/git/blob/v2.54.0/Documentation/git.adoc#L762-L778)). Added in 2.32 ([RelNotes 2.32.0#L88-L93](https://github.com/git/git/blob/v2.54.0/Documentation/RelNotes/2.32.0.adoc#L88-L93)).
  - A generated file that `include`s both real files and then appends the reset + helper sections would behave like A.
  - Costs: a file per host and project. `git config --global` writes by agents land in the generated file. *Inferred, not tested.*
- **`GIT_CONFIG_NOSYSTEM`** skips the system file and, on Apple Git, the built-in file (E0).
- **Separate `HOME`/`XDG_CONFIG_HOME`.** git, `gh` (`GH_CONFIG_DIR` defaults to `$XDG_CONFIG_HOME/gh` or `$HOME/.config/gh`, [gh help_topic.go#L106-L110](https://github.com/cli/cli/blob/v2.105.0/pkg/cmd/root/help_topic.go#L106-L110)), ssh (`~/.ssh`) and the agent CLIs' own config would all lose the user's setup. This breaks R3.
  - actions/checkout does this only on throwaway runners: it copies `~/.gitconfig` into `$RUNNER_TEMP/<uuid>` and sets `HOME` there ([git-auth-helper.ts#L86-L124](https://github.com/actions/checkout/blob/v7.0.1/src/git-auth-helper.ts#L86-L124)).

### `includeIf`

- **Conditions.** `gitdir:` (glob on the resolved `.git` location; linked worktrees resolve to the main `.git/worktrees/<name>`), `gitdir/i:`, `onbranch:`, and `hasconfig:remote.*.url:` ([config.adoc#L105-L190](https://github.com/git/git/blob/v2.54.0/Documentation/config.adoc#L105-L190)). `hasconfig` was added in 2.36 ([RelNotes 2.36.0#L127-L130](https://github.com/git/git/blob/v2.54.0/Documentation/RelNotes/2.36.0.adoc#L127-L130)). Files included via `hasconfig` may not contain remote URLs.
- **`gitdir`** worked for a repo under the pattern only (E8). bb threads can also run in the **Project checkout** environment (this thread does, per `bb status`), which is the user's own checkout. So `gitdir` can't separate agents from the user.
- **`hasconfig:remote.*.url:https://host/owner/**`** worked (E7), including from an env-provided include. It keys on the repo's remotes, not on who runs git, so the user's own clones match too (R1 ❌).
- **`onbranch`** keys on branch names. It is irrelevant to identity.

### `http.<url>.extraHeader`, `url.<base>.insteadOf`, askpass

- **`http.extraHeader`** adds headers. It is multi-valued, an empty value resets it ([config/http.adoc#L98-L102](https://github.com/git/git/blob/v2.54.0/Documentation/config/http.adoc#L98-L102)), and it is URL-scoped by the http rules.
  - Tested: `http.http://127.0.0.1:port/work.extraHeader` from `GIT_CONFIG_COUNT` was sent preemptively to `/work/…` only, not `/other/…` (E9).
  - `GIT_TRACE_CURL` prints `Authorization: token <redacted>` (E10).
  - Problem for us: the token itself must sit in env or in a config file. Contributed env is shown in plain text on the timeline (SDK `PLUGIN_PROVIDER_ENV_*` schema; spec §7.6). Env is also inherited by every child process.
- **How actions/checkout uses it.**
  - It sets `http.<origin>/.extraheader = AUTHORIZATION: basic base64(x-access-token:<token>)` ([git-auth-helper.ts#L57-L64](https://github.com/actions/checkout/blob/v7.0.1/src/git-auth-helper.ts#L57-L64)).
  - In v6 and later it writes the header into a separate `git-credentials-*.config` file under `$RUNNER_TEMP`. It first writes a placeholder with `git config`, then swaps in the real value with a file write, "to avoid the credential being captured by process creation audit events". Then it references the file with `includeIf.gitdir:<repo>/.git.path` and `…/.git/worktrees/*.path` ([#L326-L410](https://github.com/actions/checkout/blob/v7.0.1/src/git-auth-helper.ts#L326-L410); [README.md#L16](https://github.com/actions/checkout/blob/v7.0.1/README.md#L16)).
  - Cleanup (`removeToken`) unsets the header, removes the `includeIf` entries in the repo and its submodules, and deletes only credential files under `RUNNER_TEMP` ([#L472-L512](https://github.com/actions/checkout/blob/v7.0.1/src/git-auth-helper.ts#L472-L512)).
  - `persist-credentials: true` is the default ([action.yml#L52-L54](https://github.com/actions/checkout/blob/v7.0.1/action.yml#L52-L54)). The token is on disk for the job's lifetime, which is acceptable on an ephemeral runner but not under R4.
- **`url.<base>.insteadOf`** rewrites URL prefixes; the longest match wins ([config/url.adoc#L1-L17](https://github.com/git/git/blob/v2.54.0/Documentation/config/url.adoc#L1-L17)).
  - Rewriting to `https://user:token@host/…` puts the token in config.
  - A token typed into a remote is stored verbatim in `.git/config` and shown by `git config remote.origin.url` (E10). Git redacts it in some error messages ([RelNotes 2.27.0#L392-L394](https://github.com/git/git/blob/v2.54.0/Documentation/RelNotes/2.27.0.adoc#L392-L394)) but not in config.
- **`GIT_ASKPASS`/`SSH_ASKPASS`** are only consulted when no helper produced a credential ([gitcredentials.adoc#L28-L42](https://github.com/git/git/blob/v2.54.0/Documentation/gitcredentials.adoc#L28-L42)). The user's osxkeychain host-level item would answer first, so askpass alone cannot override his identity.
  - VS Code uses it per spawned git process: it sets `GIT_ASKPASS` to a script that calls back into the extension over IPC, plus `SSH_ASKPASS` with `SSH_ASKPASS_REQUIRE=force` ([askpass.ts#L33-L48](https://github.com/microsoft/vscode/blob/1.147.0/extensions/git/src/askpass.ts#L33-L48), [askpass.sh](https://github.com/microsoft/vscode/blob/1.147.0/extensions/git/src/askpass.sh)).

### SSH

- **Commands.** `GIT_SSH_COMMAND` overrides `core.sshCommand` ([config/core.adoc#L266-L271](https://github.com/git/git/blob/v2.54.0/Documentation/config/core.adoc#L266-L271); [git.adoc#L718-L750](https://github.com/git/git/blob/v2.54.0/Documentation/git.adoc#L718-L750)).
- **A per-agent key without disk.** Start a dedicated `ssh-agent`, feed the key in on stdin (`ssh-add -`), and point agents at it with `SSH_AUTH_SOCK` plus `GIT_SSH_COMMAND="ssh -o IdentitiesOnly=yes -o IdentityAgent=…"`. *Inferred from OpenSSH behaviour; not tested.*
  - Remotes are HTTPS today, so it would also need `url.ssh://git@host/owner/.pushInsteadOf=https://host/owner/` in env config.
  - 1Password's agent routes keys per host with `IdentityAgent` and a public-key `IdentityFile` in `~/.ssh/config`, which edits a user file. It also warns about servers' six-key limit ([1Password SSH agent advanced](https://www.1password.dev/ssh/agent/advanced/)).
- **Gitea SSH.** Deploy keys are per repository and created read-only or read/write ([API: repo-create-key](https://docs.gitea.com/api/operations/repo-create-key/)). There is no owner-level deploy key, so they don't fit `host/owner` mappings. SSH authenticates by key only; Gitea has no token-over-SSH. *The negative claim is inferred from the auth code paths read here.*

### Gitea specifics (v28.4.0 source)

- **Any Basic username works with a token.** `parseAuthBasic` treats the **password** as the token unless the password is empty or `x-oauth-basic`, in which case the *username* is the token ([basic.go#L47-L71](https://github.com/go-gitea/gitea/blob/v28.4.0/services/auth/basic.go#L47-L71)). `VerifyAuthToken` then tries, in order, an OAuth2 access token, a personal access token (looked up by its SHA) and an Actions task token, and takes the user from the **token**. The Basic username is never compared ([#L74-L127](https://github.com/go-gitea/gitea/blob/v28.4.0/services/auth/basic.go#L74-L127)).
  - So `username=x-access-token`, the token owner's name or anything else works.
  - Password sign-in is only tried if `EnableBasicAuth` is on ([#L132-L150](https://github.com/go-gitea/gitea/blob/v28.4.0/services/auth/basic.go#L132-L150)).
- **Headers.** The parser accepts `Basic`, `token` and `Bearer`, case-insensitively ([httpauth.go#L26-L43](https://github.com/go-gitea/gitea/blob/v28.4.0/modules/auth/httpauth/httpauth.go#L26-L43)). The OAuth2 method takes the token from `Authorization: token|Bearer …` or, unless `DISABLE_QUERY_AUTH_TOKEN`, from `?token=` or `?access_token=` ([oauth2.go#L84-L106](https://github.com/go-gitea/gitea/blob/v28.4.0/services/auth/oauth2.go#L84-L106)).
  - Git HTTP routes enable Basic, OAuth2 and DeployToken ([web.go#L119-L141](https://github.com/go-gitea/gitea/blob/v28.4.0/routers/web/web.go#L119-L141), [#L1776](https://github.com/go-gitea/gitea/blob/v28.4.0/routers/web/web.go#L1776)).
  - So `extraHeader: Authorization: token <pat>` and helper `authtype=Bearer` should both work. *Not tested against a real Gitea.*
  - The API docs say "for historical reasons, Gitea needs the word `token`" ([API usage](https://docs.gitea.com/development/api-usage)).
- **401 realm.** Unauthenticated git requests get `WWW-Authenticate: Basic realm="Gitea"` when OAuth2 is enabled, which makes GCM try its OAuth flow. Otherwise the realm is `"Gitea (Basic Auth)"` ([githttp.go#L145-L158](https://github.com/go-gitea/gitea/blob/v28.4.0/routers/web/repo/githttp.go#L145-L158)).
- **Scopes.**
  - Git HTTP checks the token's `repository` scope at the required level. Read is enough for fetch; write is needed for push ([githttp.go#L162](https://github.com/go-gitea/gitea/blob/v28.4.0/routers/web/repo/githttp.go#L162); [permission.go#L47-L73](https://github.com/go-gitea/gitea/blob/v28.4.0/services/context/permission.go#L47-L73)).
  - Scopes are categories × read/write, plus `all` and a public-only flag. There is **no per-org or per-repo PAT restriction** ([API usage](https://docs.gitea.com/development/api-usage)).
  - To limit an agent to one owner, use a dedicated bot user that only belongs to that org. The `username` in a mapping is then just cosmetic.
- **HTTPS deploy tokens.** v28.x adds repo-scoped tokens, read-only or read/write, used as the Basic password over HTTPS ([deploy_token.go](https://github.com/go-gitea/gitea/blob/v28.4.0/services/auth/deploy_token.go); [PR #37306](https://github.com/go-gitea/gitea/pull/37306); [API: repo-create-deploy-token](https://docs.gitea.com/api/next/operations/repo-create-deploy-token/)). They are per repo, so they don't fit `host/owner`.

---

## Q3. How others do it

- **actions/checkout:** a token header in a temp credentials config included through `includeIf.gitdir`, a placeholder swap to keep the token out of argv, a temporary `HOME` for global changes, and removal of exactly what it added during cleanup. Details in Q2.
- **`gh auth setup-git [--hostname h]`:**
  - It writes, per host (and `gist.` host), `git config --global --replace-all credential.https://<host>.helper ""` and then `--add … "!<gh> auth git-credential"` ("use a blank value … to sever the chain of credential helpers", [helper_config.go#L20-L65](https://github.com/cli/cli/blob/v2.105.0/pkg/cmd/auth/shared/gitcredentials/helper_config.go#L20-L65)). That is the reset pattern, applied host-wide in global config.
  - `gh auth git-credential` answers only `protocol=https`. It uses `GH_TOKEN`/`GITHUB_TOKEN` when set; env tokens get username `x-access-token`. It refuses when git's username differs from the stored user ([helper.go#L110-L193](https://github.com/cli/cli/blob/v2.105.0/pkg/cmd/auth/gitcredential/helper.go#L110-L193)).
  - **Consequence for bb:** if the plugin injects `GH_TOKEN` into an agent's env, the user's existing gh helper already gives agents that token for github.com git without any git config change. Such a value is visible on the timeline, though.
- **Git Credential Manager:**
  - `credential.namespace` prefixes stored keys as `{namespace}:{service}` ([configuration.md#L550-L562](https://github.com/git-ecosystem/git-credential-manager/blob/v3.0.2/docs/configuration.md#L550-L562)). `credential.useHttpPath` and URL-scoped settings follow git ([#L750-L800](https://github.com/git-ecosystem/git-credential-manager/blob/v3.0.2/docs/configuration.md#L750-L800)).
  - For several identities on one host it recommends putting the username in the remote URL (`https://user@host/…`) so lookups differ ([multiple-users.md](https://github.com/git-ecosystem/git-credential-manager/blob/v3.0.2/docs/multiple-users.md)). That rewrites remotes and still stores tokens in the OS store (row M).
- **VS Code / Dev Containers:**
  - The integrated git sets `GIT_ASKPASS`/`SSH_ASKPASS` per spawned git process (Q2).
  - Dev Containers copy the local `.gitconfig` into the container. They reuse the host credential helper ("Credentials you've entered locally will be reused in the container and vice versa") and forward the local ssh-agent ([sharing-git-credentials.md](https://github.com/microsoft/vscode-docs/blob/284f20ec9cfc6589f9505c1a5895056e728d355d/remote/advancedcontainers/sharing-git-credentials.md)). That shares the user's identity; it doesn't separate it.
- **Claude Code cloud sessions:** "your GitHub credentials stay encrypted on Anthropic's servers and never enter a session's VM", and git goes through a GitHub proxy that attaches the credential server-side ([claude-code-on-the-web](https://code.claude.com/docs/en/claude-code-on-the-web)).
  - Self-hosted runners must supply credentials that work without prompts. The runner sets `GIT_TERMINAL_PROMPT=0`, `BatchMode=yes` and `GCM_INTERACTIVE=never` and clears `core.askPass`.
  - The docs advise against long-lived credentials baked into images, and recommend per-session, least-scoped tokens via a `credential.helper`, `GIT_SSH_COMMAND` or a repo-limited deploy key ([self-hosted-environments-deploy](https://code.claude.com/docs/en/self-hosted-environments-deploy)).
- **Codex cloud:** secrets are "only available to setup scripts … removed before the agent phase starts". Env vars persist for the whole task ([cloud environment](https://learn.chatgpt.com/docs/environments/cloud-environment)). The page doesn't describe git push credentials.
  - Codex CLI's `shell_environment_policy` default excludes `*KEY*`, `*SECRET*` and `*TOKEN*`, but `ignore_default_excludes` defaults to true (see [infisical-agent-secrets.md §Codex](infisical-agent-secrets.md); [config_types.rs#L232-L271](https://github.com/openai/codex/blob/0bfb8467da6ace1d0628f36fcda905084d3e0e96/codex-rs/protocol/src/config_types.rs#L232)).
  - If a user turns the excludes on, `GIT_CONFIG_KEY_<n>` matches `*KEY*` and is stripped while `GIT_CONFIG_COUNT` stays. Every git command then fails (E13). Doctor should check.
- **C‍ursor background agents:** not researched beyond a search that found no first-party git-auth page. *Unverified.*
- **1Password:** the SSH agent with per-host `IdentityAgent`/`IdentityFile` (Q2). No `op`-based git HTTPS helper was found in first-party docs during this pass. *Unverified.*
- **Infisical and Doppler:** no first-party git credential helper or git guidance was found ([search of infisical.com docs](https://infisical.com/docs/documentation/platform/agent-proxy/quickstart/credentials)). The Infisical agent proxy injects credentials into HTTP by host; its page doesn't mention git. Doppler was not found either. *Unverified negatives.*

---

## Q4. Assessment notes behind the table

- **A vs C.** Both use the same reset-and-helper section. The only difference is *where* it lives. In `~/.gitconfig` (C) the user's own processes read it. In provider env (A) only agent processes do. A also drops `useHttpPath`, the wrapper file, per-host install and the ownership-marker bookkeeping in `src/git-helper.ts`.
- **A's budget.** The resolver returns at most 32 entries, names must match `^[A-Z_][A-Z0-9_]*$`, and names must be unique ([host-policy.js `pluginProviderEnvEntriesSchema`](../../node_modules/@get-bb/plugin-sdk/dist/internal/host-policy.js)). Git costs 2N+1 entries for N prefixes. The `{ serverPath }` value form exists in the schema but its semantics were not researched.
- **A's scope.** It reaches every process the provider starts, and git started by those. *Assumed from spec §7.6; not verified here:*
  - Claude Code and Codex shells inherit the provider env.
  - bb terminals opened by the user in a thread do **not** get provider env.
  - bb's own UI-initiated git (commit, push, merge) runs outside the provider process.
- **Fail-closed vs fail-open.**
  - If `bb` is missing, the inline helper prints `exec: bb: not found`. The chain was reset, so git then fails ("terminal prompts disabled"): fail-closed (E12).
  - If the env never arrives (older git, a stripped env, an unmapped case variant), git uses the user's chain. The agent then acts **as the user** for that owner, which is today's behaviour without the plugin. Only doctor can catch this.

---

## Empirical results (git 2.54.0, Apple Git-157)

Setup: a throwaway dir under `/tmp` with `GIT_CONFIG_SYSTEM` and `GIT_CONFIG_GLOBAL` pointing at temp files. The temp system file reproduces the user's shape: `osxkeychain` → a fake "keychain" helper that answers only host-level lookups. The temp global file holds the gh-style reset + fake gh helper for github.com. Fake agent helpers log their stdin and argv. Hosts are under `example.test`, plus a local Python HTTP server on 127.0.0.1 that logs only the auth scheme and Basic username. Tokens are fake strings. Commands were mostly `git credential fill` and `git ls-remote`.

- **E0 — Apple built-in config.** `GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_GLOBAL=/dev/null git config --show-scope --get-all credential.helper` → `unknown file:/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig osxkeychain`. With `GIT_CONFIG_NOSYSTEM=1` → nothing.
- **E1 — baseline.** `…/work/r.git` and `…/other/r.git` → keychain helper, host-level, no path. `github.com` → gh helper only.
- **E2 — recommended env config (reset + helper, + useHttpPath in that run).**
  - `…/work/r.git` → agent helper only, with `path=work/r.git` → agent token.
  - `…/other/r.git` → keychain only, no path (unchanged).
  - `github.com` → gh only (unchanged).
  - `…/workers/…` → keychain. `…/Work/…` → **keychain** (case-sensitive path). Uppercase host and `:443` → agent. `user@host/work/…` → agent (username passed through). `https://host/work` (no repo) → agent helper got `path=work`.
  - `git -c` helpers ran after the env helpers.
- **E3 — env includes and prompts.**
  - `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=include.path GIT_CONFIG_VALUE_0=<abs file>` behaved like E2.
  - A relative value gave `error: relative config includes must come from files`. A missing file was silently ignored.
  - `credential.interactive=false` with no answers gave `fatal: unable to get password from user`. `GIT_TERMINAL_PROMPT=0` gave `terminal prompts disabled`.
  - A `credential.https://host/other.username=someone` setting was passed to the keychain helper as `username=someone`.
- **E4 — appending without a reset (failure mode).** The keychain helper was asked first, *with* the path, before the agent helper. On `git credential approve`, the agent's username and token were sent to the keychain helper's `store`.
  - **Incident:** in this run Apple's built-in `osxkeychain` was also in the chain (E0 had not yet been discovered). It wrote one item to the real login keychain: host `git.example.test`, user `bot`, password the fake string `AGENTTOKEN`.
  - It was removed immediately with `git-credential-osxkeychain erase` for that exact host/user/password. `security find-internet-password -s git.example.test` confirmed it was gone.
  - No real credential or real host was involved. The later runs reset the chain first.
- **E5 — path-scoped global sections (spec §7.4 shape).** Same matching as E2 (covered by the E2 and E7 runs with the sections in config files).
- **E6 — original bug.** A host-level section with `useHttpPath=true` + agent helper on `…/other/r.git`: the keychain was asked with `path=other/r.git` (no host-level match), then the agent helper, then `fatal: credential helper '…' told us to quit`.
- **E7 — `includeIf hasconfig:remote.*.url:https://git.example.test/work/**`.**
  - Repo with a `work` remote, asking for a `work` URL → agent.
  - Repo with an `other` remote, asking for a `work` URL → keychain.
  - Repo with a `work` remote, asking for an `other` URL → keychain.
  - It also worked when included from `git -c include.path=…`.
- **E8 — `includeIf gitdir:<tmp>/wt/`.** Repo inside → agent. Repo outside → keychain.
- **E9 — HTTP end-to-end (local server).**
  - Env-scoped helper: first request had no auth and got 401 `Basic`. Git called the helper with `capability[]=authtype capability[]=state … path=work/r.git wwwauth[]=Basic realm="t"`. The retry carried `Basic user=bot`.
  - A helper returning `capability[]=authtype authtype=Bearer credential=… ephemeral=1` → the retry carried `Bearer`.
  - `GIT_CONFIG_COUNT`-provided `http.<base>/work.extraHeader=Authorization: token …` → sent on the *first* request to `/work/…` only. `/other/…` got none.
- **E10 — leakage checks.**
  - `GIT_TRACE_CURL` showed `Authorization: token <redacted>`.
  - A remote `http://bot:FAKETOKEN@…` is stored verbatim in `.git/config`. The fetch error message printed the URL without the credential.
- **E11 — unmapped and other hosts** under the recommended env behaved exactly like the baseline (E1). See E2.
- **E12 — inline helper, no wrapper file.**
  - The exact `GIT_CONFIG_VALUE_1` form in the Recommendation, with a fake `bb` on `PATH`: `…/work/r.git` → fake bb called with the prefix → token. `…/other/r.git` → keychain.
  - `approve`/`reject` produced no helper output, and osxkeychain was not run.
  - `GIT_TRACE=1` with Apple's built-in config active shows only the inline helper running, not `osxkeychain`.
  - Child git from an alias inherited it.
  - A helper that never reads stdin succeeded 5 out of 5 times, but the snippet drains stdin anyway.
  - With `bb` absent: `exec: bb: not found`, then `terminal prompts disabled` (fail-closed).
- **E13 — broken env.**
  - `GIT_CONFIG_COUNT=1` alone → `error: missing config key GIT_CONFIG_KEY_0` / `fatal: unable to parse command-line config`, exit 128 (all git commands).
  - `GIT_CONFIG_PARAMETERS="'include.path'='/nonexistent'"` → read as command scope.

---

## Open questions / unverified

- **Provider env reach.** Do all bb providers (Claude Code, Codex, Pi, ACP) pass `contributeEnv` values to the shells and tools the agent runs? Do the user's bb terminals and bb's own UI git operations get them? Assumed yes/no/no, not verified.
- **Shell profiles.** Does Claude Code's shell snapshot or the user's login profile override contributed `GIT_CONFIG_*`? Not tested.
- **CLI output logging.** Does bb record a plugin CLI command's **stdout** anywhere (logs, timeline)? If so, `bb infisical git-credential get` output would leak the token. The spec already depends on it not being recorded.
- **Real Gitea.** Gitea behaviour was read from v28.4.0 source, not tested against git.example.com, whose version is unknown. Specifically untested: `Bearer` via helper `authtype`, and `token` via `extraHeader`.
- **Older git.** Versions that dropped or added features before 2.31 (Linux hosts) were not tested. The authtype/ephemeral version (2.46) comes from gh's source comment, not git's release notes.
- **Apple osxkeychain.** Apple's build was not diffed against upstream `contrib/credential/osxkeychain`. The path-specific miss is inferred from upstream source plus the observed incident.
- **SSH.** The dedicated ssh-agent approach and `pushInsteadOf` were not tested.
- **`{ serverPath }`.** The semantics of the `{ serverPath }` env value form in the bb SDK were not researched.
- **Other agents' docs.** C‍ursor background agents, 1Password `op` git integration, and Doppler/Infisical git guidance: no first-party docs found in a short search. Treat as unknown, not as "doesn't exist".
- **Owner case.** Gitea owner names are case-insensitive, but git's credential path match is case-sensitive. How often agents see differently-cased remotes is unknown. Doctor could compare each worktree's `remote.*.url` with the mappings.

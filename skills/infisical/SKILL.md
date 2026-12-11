---
name: infisical
description: Use centrally managed Infisical credentials for commands, discover available keys, diagnose missing access, or configure git authentication in bb.
---

Use `bb infisical list` to discover applicable identity folders and key aliases. Agents use the UPPER_SNAKE spelling: github-deploy-pat → GITHUB_DEPLOY_PAT, plane → PLANE, gitea.url → GITEA_URL. Every character outside A–Z, 0–9 and underscore becomes underscore; leading digits get an underscore prefix. Protected names after conversion and empty/all-underscore names are skipped. Conversion collisions fail with both original names and their folders/identities; select an identity or rename a key in Infisical.
Run commands needing credentials with `bb infisical run -- <cmd> [args…]`.
For GitHub, use `bb infisical run -- gh …`; `gh` reads `GITHUB_TOKEN`.
Use repeatable `--identity <name>` to narrow the applicable identities, and
`--timeout 30s` when appropriate (default 10 minutes). Commands run on the bb
server machine with no shell. Remote threads should use the user's opt-in autoInject.
Long-running servers and streaming commands are outside v1.

Output replaces recognized secrets with `[infisical:UPPER_SNAKE_KEY]`. `get`, identity key filters and git mapping keys accept either original or converted names. Masking guards
against accidental leakage; a determined agent can transform a value to bypass
it. This is not a security boundary. Values you see reach your model provider.
Keep secret values out of files, commits, PRs and
messages. Values shorter than four characters cannot be masked; heed warnings.
Auto-injected values are plain text in bb's provider.env-resolved timeline event.

Commands:

- `get <NAME> [--identity <name>]` prints a value only for readable identities.
  Prefer `run` when a command needs the value.
- `list [--identity <name>] [--json]` shows names, secretPaths, flags and skipped keys.
- Use git normally: agent env supplies prefix-scoped reset + inline helpers for
  applicable identities, independent of autoInject. No host installation or user
  files are needed. Tokens go directly to git; never run credential get to inspect
  them. Other owners/hosts use the normal helpers. Owner case must match remotes.
- If provider env is filtered or the shared 32-entry budget is full, use
  `bb infisical run -- git …` on the bb server host. It supplies the same config
  without the provider cap. Secrets keep their existing order; git env is all or
  nothing. Git >=2.31 is required; SSH and bb UI git operations are not covered.
- `doctor [--refresh-env] [--uninstall-git-helper]` diagnoses API access, expiry,
  git environment capacity/captured config, server git version, Codex exclusions
  and legacy helper leftovers. Install is retired; uninstall removes only our old
  entries and ownership markers. Doctor/list/Settings warn when git env is omitted.
  After installation, verify Claude/Codex shell propagation with an agent running
  `git config --get-regexp credential`; check COUNT/KEY presence, never tokens.
  Codex shell_environment_policy and shell profiles may filter GIT_CONFIG_KEY_*.
- `identity list` shows metadata. `identity add`, `identity update <name>` and
  `identity remove <name>` require the user to submit a composer form in a thread.
  The form takes folder rows; the and-subfolders switch serializes a trailing `/**`.
  Updates prefill existing paths. Each folder is validated before saving;
  duplicate or overlapping paths are rejected. Old single-path identities load
  automatically and migrate on their next save.
  For missing access, tell the user to use Settings → Infisical or run `bb infisical identity add`. Never ask them to paste credentials into chat. Names are read-only on Edit; Never expiry matches Infisical Client Secret TTL 0.

Global identities apply everywhere. Project identities override globals.
Same-scope conflicts between identities require selecting an identity.
A duplicate key across folders within one identity (including recursive
subfolders) requires renaming a key in Infisical; `--identity` cannot resolve it.
Auto-inject requires readable access, converts all names to UPPER_SNAKE, and injects at most 32 entries.
When access is missing, tell the user the key name, folder, and identity that should
hold it. For expired credentials, point to `bb infisical identity update <name>`.

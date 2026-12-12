# Changelog

All notable changes are documented here, following Keep a Changelog.
Versions follow Semantic Versioning. Published tags are immutable and match package.json.

## [Unreleased]

### Changed
- Development dependencies: `@get-bb/plugin-sdk` pinned to 0.6.255 (the SDK bb 0.52.0 ships) and the runtime-shimmed UI packages synced with `bb plugin types`. No runtime change; `engines` unchanged.

## [1.3.1] - 2026-12-11
### Changed
- Published on GitHub at hayes0724/bb-plugin-infisical under the MIT license; install with `bb plugin install 'git:https://github.com/hayes0724/bb-plugin-infisical.git@^1.3.0'`.
- The default site URL for new identities is Infisical Cloud (`https://app.infisical.com`). Saved identities keep their own site URL. Before upgrading from v1.2 or earlier, set `siteUrl` to your server (`bb plugin config infisical set siteUrl <url>`), because identities saved without a site URL take the setting's value.
- Agent-facing messages ask "the user" instead of naming a person, and the identity form waits with "Waiting for you".
- `npm run release` publishes the GitHub release with `gh release create` instead of the Gitea API.

## [1.3.0] - 2026-12-11
### Added
- Each identity has its own Infisical site URL, so identities can use different Infisical servers. The identity form has a Site URL field; Settings rows name the server when identities use more than one; `doctor` and the status line probe every site in use and say which one is unreachable; `list --json` and `identity list` include the site.

### Changed
- The `siteUrl` setting is now the default site URL for new identities. Changing it no longer signs every identity in again or moves saved identities. Identities saved before this version get the setting's value on first load, written back once.
- Changing an identity's site URL requires typing its Client Secret again; a stored secret is only ever sent to the site it was saved for.
- Unreachable and generic check failures point at the identity's site URL instead of the setting.

## [1.2.0] - 2026-11-26
### Added
- Settings → Infisical has a "Keys and where they go" section: each key's converted and original name, source identity and folder (or the import it came from), and where it goes — agent auto-inject providers, run/get or run only, git mappings — or why not: overridden by a project identity, skipped protected or empty name, outside the key filter, over the 32-key limit, or a conflict. View it as any project, one bb project or no project, and for one identity; each identity row links to its keys, and Check checks only the identities shown. It's built from the last real checks without signing in; key names (never values) are kept in the last-check summary so it survives restarts.
- Identity rows keep their last check across restarts (a `0600` summary next to `identities.json` with counts and key names, never values), show per-row Checking… progress, and mark results older than 24 hours as Stale.
- Settings, Recent use and the forms have distinct waiting states: "Infisical plugin is starting…" (Status counts down and retries; the other sections wait quietly), "Reconnecting to bb…", a plugin bb reports as failed or turned off, a window that may be out of date, and "Couldn’t refresh …" with Retry while earlier data stays on screen.

### Changed
- Settings status shows Infisical reachability, the login-shell environment (capturing, captured or fallback) and git config warnings as separate parts, each with its own state. Git warnings come from the last Run checks, daily schedule or doctor.
- Lockout protection lives in the sign-in itself and covers every path (Settings, the form, `run`, `get`, `list`, `doctor`, git diagnostics, auto-inject). A refused secret pauses for 5 minutes, a locked identity pauses every secret for its Client ID for 5 minutes, any refused sign-in also pauses the whole Client ID for 35 seconds (longer than Infisical's 30-second failure window), and a 429 pauses it for 60 seconds. Only one sign-in per Client ID runs at a time. Auto-inject skips a paused identity quietly; a Settings check still reuses a valid token; a paused result never replaces the last real one. This replaces the 60-second wait after a rejected test.
- Sign-in failures name the cause from Infisical's fixed messages: rejected, temporarily locked (shown as Locked with the time left), expired, usage limit, busy (shown as Paused), or rate-limited.
- Run checks and row checks share one run at a time on the server, so repeated clicks never repeat sign-ins.
- Save in the identity form skips folder discovery; Test connection still discovers. Discovery runs alongside the secrets fetch.
- The identity form keeps Cancel available during a check (not while saving), says "Still checking…" after 5 seconds, and shows an unreachable Infisical as its own failure instead of a folder error.

### Fixed
- Settings no longer signs in identities when it opens or refreshes; status only probes reachability.
- Auto-inject and `list` no longer sign in again after Infisical refused an identity's secret, which could lock it from parallel agent threads.
- Settings shows a starting state instead of an error while bb is still loading the plugin.
- Identities still list when the bb projects lookup fails.
- Opening a form for an unknown identity is refused without being recorded as a plugin failure.

## [1.1.1] - 2026-11-26
### Fixed
- Load reliably when bb starts. Plugin setup awaited the provider catalog, which bb answers only after every plugin has loaded, so each server start hit the 30-second load timeout and the plugin stayed in error until reloaded. `claude-code`, `codex` and `pi` now get auto-inject immediately and catalog providers (ACP) are added in the background. A failed catalog logs one warning.
- Start the login-shell environment capture without waiting for it during setup; `run`, `list`, `doctor`, Settings status and auto-inject share one capture, with the same fallback reporting as before. Auto-injected secrets no longer wait for the capture at all; only identities with git mappings do.
- A provider id that bb refuses to register is logged and skipped without stopping registration of the others.
- Deflake the SIGKILL-escalation test and give the Edit-form app test a 15-second timeout on busy machines.

## [1.1.0] - 2026-11-21
### Fixed
- Isolate Git test environments from inherited agent credential configuration so tests and release validation also pass inside plugin-enabled agent shells.
- Give agents per-process git helper configuration and a run-command fallback without changing user git config or keychain. Append captured git config, enforce the shared provider budget atomically alongside secrets, and report diagnostic warnings. Retire installation and preserve exact-ownership cleanup of earlier generic, host and owner-prefix helper entries.

## [1.0.1] - 2026-11-21
### Added
- Release and release-publish commands with dry-run planning, validation, changelog promotion, immutable version tags and optional Gitea release publication.
- Git helper uninstall and doctor warnings for missing helpers and obsolete host mappings.

### Fixed
- Scope git credential helpers and useHttpPath to mapped hosts across all identities; preserve existing keychain and gh helpers, migrate our old generic helper, and make installation idempotent.
- Ship `@get-bb/plugin-sdk` as a runtime dependency so `bb plugin install` from git can build the frontend bundle (git installs omit devDependencies).

## [1.0.0] - 2026-11-21

### Added
- Universal Auth identities, masked credential commands, opt-in provider environment injection, git mappings and expiry reminders (02ab342).
- Multiple folders per identity, recursive selections, migration and conflict detection (e218a28).
- Reviewed identity-form and Settings experience (5164502).
- Guided identity forms, useful Settings checks and discovery, UPPER_SNAKE secret aliases, calendar expiry dates and check freshness (0c2721b).

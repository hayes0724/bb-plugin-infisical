import { expiryDay } from "./src/expiry";
import { reopenDefaults } from "./src/form-defaults";
import {
  envName,
  keyLabel,
  normalizeFolder,
  normalizeSiteUrl,
} from "./src/identity-rules";
import { recentUse } from "./src/recent-use";
import { contract, type Check } from "./src/contracts";
import {
  cliCommand,
  defineCli,
  PluginCliError,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
  type PluginCliContext,
  type PluginCliCommand,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { join } from "node:path";
import {
  Store,
  Client,
  applicable,
  merge,
  run,
  getValue,
  credential,
  autoEntries,
  doctor,
  days,
  identitySchema,
  checkHost,
  describeKeys,
  SignInPausedError,
  type SignInPause,
  type Identity,
  type KeySource,
} from "./src/engine";
import { buildEnvMap } from "./src/env-map";
import { captureEnv } from "./src/environment";
import { gitEnvironment } from "./src/git-env";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { hostContract } from "./src/host-contract";
import {
  CheckSummaryStore,
  RATE_LIMITED_MESSAGE,
  SIGN_IN_MESSAGES,
  lockedWaitMessage,
  pausedMessage,
  UNREACHABLE_MESSAGE,
  UNREACHABLE_FORM_MESSAGE,
  GENERIC_FAILURE,
  GENERIC_FORM_FAILURE,
  SITE_SECRET_MESSAGE,
  SITE_URL_INVALID_MESSAGE,
  isFixedCheckMessage,
} from "./src/check-summary";
export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    siteUrl: {
      type: "string",
      label: "Default Infisical site URL",
      description:
        "Prefilled when you add an identity. Each identity keeps its own site URL, so changing this doesn't move existing identities.",
      default: "https://app.infisical.com",
      experimental_schema: z.url().refine((s) => {
        const u = new URL(s);
        return !u.username && !u.password && !u.search && !u.hash;
      }, "Use an origin without credentials"),
    },
  });
  const store = new Store(
    join(bb.server.experimental_dataDir, "plugins", bb.pluginId),
  );
  const audit = async (event: Parameters<Store["audit"]>[0]) => {
    await store.audit(event);
    bb.rpc.experimental_invalidate(["activity"]);
  };
  // Prefills new identities, and gives identities saved before v1.3 (one
  // global site URL) the site they used.
  let defaultSite = normalizeSiteUrl((await settings.get()).siteUrl);
  let identities = await store.load(defaultSite);
  // Write the migrated site URLs so a later default change can't move them.
  // Skipped while unreadable records exist: a save would drop them.
  if (store.migratedCount && !store.invalidIdentityCount)
    await store.save(identities).catch(() =>
      bb.log.warn("Infisical could not store migrated identity site URLs"),
    );
  const client = new Client();
  let disposed = false;
  // Started, not awaited: the login shell must not count toward bb's plugin load
  // timeout. Consumers await this one promise; --refresh-env replaces it.
  let envState: "pending" | "captured" | "fallback" = "pending";
  // The settled login-shell env, for the keys map's git budget (never awaited).
  let capturedEnv: NodeJS.ProcessEnv | null = null;
  const startCapture = () => {
    const capture = captureEnv();
    envState = "pending";
    void capture.then((result) => {
      if (disposed || base !== capture) return;
      envState = result.captured ? "captured" : "fallback";
      capturedEnv = result.env;
      try {
        bb.rpc.experimental_invalidate(["status"]);
      } catch {}
    });
    return capture;
  };
  let base = startCapture();
  // Last check per identity. In memory it may carry key names (saved-configuration
  // reads); on disk only the fixed-text summary (src/check-summary.ts).
  const summaries = new CheckSummaryStore(store.dir);
  const lastChecks = new Map<string, Check>(await summaries.load());
  for (const name of lastChecks.keys())
    if (!identities.some((i) => i.name === name)) lastChecks.delete(name);
  // After dispose bb has already loaded the replacement instance, which owns
  // the file now: never write behind it.
  // The last real result per identity: what is stored and what the keys map
  // uses. A "paused" result (we didn't ask Infisical) is shown on the row but
  // never replaces it.
  const realChecks = new Map<string, Check>(lastChecks);
  const persistChecks = () =>
    disposed ||
    void summaries.save(
      [...realChecks].filter(([name]) =>
        identities.some((i) => i.name === name),
      ),
    );
  const recordCheck = (name: string, check: Check) => {
    lastChecks.set(name, check);
    if (check.code !== "paused") realChecks.set(name, check);
    persistChecks();
  };
  let gitWarningsCache: { items: string[]; checkedAt: string } | null = null;
  // Providers with an env contributor; the keys map shows null until bb's
  // catalog has answered (fixed ids alone would undercount).
  const contributedProviders = new Set<string>();
  let catalogLoaded = false;
  // Only new identities use the default; saved identities keep their site.
  settings.onChange((next) => {
    defaultSite = normalizeSiteUrl(next.siteUrl);
    invalidate(["status"]);
  });
  // Let the last summary write land before a reload reads it.
  bb.onDispose(() => summaries.flush());
  bb.onDispose(() => {
    disposed = true;
    client.clear();
    void base.then((captured) => {
      captured.env = {};
    });
  });
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const notify = async (body: string, threadId?: string) => {
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: { title: "Infisical", body, ...(threadId ? { threadId } : {}) },
        outputSchema: z.object({
          ok: z.literal(true),
          channels: z.array(z.enum(["web", "desktop", "mobile"])),
        }),
      });
    } catch {
      bb.log.warn("Infisical push notification unavailable");
    }
  };
  const metadata = (i: Identity) => ({
    name: i.name,
    siteUrl: i.siteUrl,
    scope: i.scope,
    infisicalProjectId: i.infisicalProjectId,
    environment: i.environment,
    secretPaths: i.secretPaths,
    readable: i.readable,
    autoInject: i.autoInject,
    daysUntilExpiry: days(i),
  });
  let pendingThread: string | null = null;
  // A disposed instance's handle is stale; its reads belong to the new one.
  const invalidate = (tags: string[]) =>
    disposed || bb.rpc.experimental_invalidate(tags);
  const refresh = () => invalidate(["identities", "status"]);
  async function checkDraft(
    draft: unknown,
    existingName?: string,
    savedConfiguration = false,
    discover = true,
  ): Promise<Check> {
    const failed = (message: string, field?: string): Check => ({
      ok: false,
      checkedAt: new Date().toISOString(),
      message,
      ...(field ? { field } : {}),
      folders: [],
      warnings: [],
    });
    const existing = identities.find((i) => i.name === existingName);
    const raw =
      draft && typeof draft === "object" && !Array.isArray(draft)
        ? (draft as Record<string, unknown>)
        : {};
    const stored = raw.clientSecret === "" && !!existing;
    // The stored Client Secret only ever goes to the site it was saved for.
    if (
      stored &&
      (typeof raw.siteUrl !== "string" ||
        normalizeSiteUrl(raw.siteUrl) !== existing!.siteUrl)
    )
      return failed(SITE_SECRET_MESSAGE, "clientSecret");
    const parsed = identitySchema.safeParse(
      stored ? { ...raw, clientSecret: existing!.clientSecret } : raw,
    );
    if (
      !parsed.success &&
      parsed.error.issues.some((issue) => issue.path[0] === "siteUrl")
    )
      return failed(SITE_URL_INVALID_MESSAGE, "siteUrl");
    if (!parsed.success)
      return failed(
        "Check the fields: use a valid name, credentials, absolute non-overlapping folders and readable access for auto-inject.",
        "clientSecret",
      );
    const i = parsed.data;
    // Infisical locks an identity (every client secret, every machine) for 300 s
    // after 3 failed sign-ins within 30 s of each other. Client.login keeps the
    // pauses for every path (src/engine.ts SignInPauses); draft clients share
    // them. Report an active pause without signing in.
    const validation = savedConfiguration ? client : new Client();
    const paused = (pause: SignInPause): Check =>
      pause.reason === "locked"
        ? {
            ...failed(
              lockedWaitMessage(pause.until - Date.now()),
              "clientSecret",
            ),
            code: "locked",
          }
        : {
            ...failed(pausedMessage(pause), "clientSecret"),
            code: "paused",
          };
    // Drafts report a pause up front. A saved check lets Client.login decide:
    // it reuses a valid token even while the Client ID is paused.
    const pause = savedConfiguration ? undefined : validation.pauses(i).get(i);
    if (pause) return paused(pause);
    const folders: Check["folders"] = [];
    // Per-key details, by configured folder; saved-configuration checks only.
    const sources = new Map<string, KeySource[]>();
    // Discovery is optional (older servers or narrower roles keep typed fields)
    // and runs alongside the secrets fetch; both share one sign-in flight.
    const discovering =
      discover &&
      (!stored ||
        (existing &&
          i.infisicalProjectId === existing.infisicalProjectId &&
          i.clientId === existing.clientId))
        ? validation.discover(i).then(
            (found) => found,
            () => undefined,
          )
        : Promise.resolve(undefined);
    try {
      // One login, shared across folder requests. No values cross this boundary.
      const secrets = await validation.secrets(
        i,
        (path, error, count, names, details) => {
          if (savedConfiguration && details) sources.set(path, details);
          folders.push({
            path,
            keyCount: count ?? 0,
            status: error ? "fail" : count === 0 ? "warn" : "ok",
            ...((!stored || savedConfiguration) && names
              ? {
                  keyNames: names.filter(
                    (name) => validation.redact(name, [i]) === name,
                  ),
                }
              : {}),
          });
        },
      );
      const merged = merge([{ identity: i, secrets }]);
      const total = Object.keys(merged.values).length;
      const warnings = folders.some((f) => f.keyCount === 0)
        ? ["No keys here. Did you mean to include subfolders?"]
        : [];
      if (merged.warnings.length)
        warnings.push(
          ...(stored && !savedConfiguration
            ? [
                "Some keys are skipped after conversion because their names are protected or empty.",
              ]
            : merged.warnings.map((w) => validation.redact(w, [i]))),
        );
      if (i.autoInject && total > 32)
        warnings.push("Auto-inject is limited to 32 UPPERCASE keys.");

      let discovery: Check["discovery"] = await discovering;
      try {
        if (discovery) {
          if (stored)
            discovery = discovery
              .filter((env) => env.slug === existing!.environment)
              .map((env) => ({
                ...env,
                folders: env.folders.filter((folder) =>
                  existing!.secretPaths.some(
                    (path) =>
                      folder === normalizeFolder(path) ||
                      (path.endsWith("/**") &&
                        (normalizeFolder(path) === "/" ||
                          folder.startsWith(normalizeFolder(path) + "/"))),
                  ),
                ),
              }));
          discovery = discovery
            .filter(
              (env) =>
                validation.redact(env.slug, [i]) === env.slug &&
                validation.redact(env.name, [i]) === env.name,
            )
            .map((env) => ({
              ...env,
              folders: env.folders.filter(
                (folder) => validation.redact(folder, [i]) === folder,
              ),
            }));
        }
      } catch {
        /* Typed fields remain available. */
      }
      return {
        ok: true,
        checkedAt: new Date().toISOString(),
        message: "Sign-in and folder access OK",
        ...(discovery ? { discovery } : {}),
        folders,
        warnings,
        // Saved configuration only (spec §4): a draft's scope may differ from
        // what the identity is allowed to disclose.
        ...(savedConfiguration
          ? {
              keys: describeKeys(
                i,
                i.secretPaths.flatMap((path) => sources.get(path) ?? []),
                (name) => validation.redact(name, [i]) !== name,
              ),
            }
          : {}),
      };
    } catch (error) {
      // Fixed messages for auth/access failures. Collision details are redacted and disclosed only for fresh credentials or saved-scope reads.
      const message = error instanceof Error ? error.message : "";
      // First: the site URL in this message may contain digits like 403/404.
      if (message.includes("Infisical unreachable"))
        return {
          // Saved checks show in Settings; drafts point at the form's field.
          ...(savedConfiguration
            ? failed(UNREACHABLE_MESSAGE)
            : failed(UNREACHABLE_FORM_MESSAGE, "siteUrl")),
          code: "unreachable",
        };
      if (error instanceof SignInPausedError) return paused(error.pause);
      if (
        message.includes("occurs in folders") ||
        message.includes("conflicts in identities")
      )
        return failed(
          stored && !savedConfiguration
            ? "Two keys collide after conversion. Rename one key in Infisical."
            : validation.redact(
                message,
                [i],
                error instanceof Error ? [error] : [],
              ),
          "secretPaths",
        );
      const signIn = message.match(/could not sign in \((\d{3})(?:, (\w+))?\)/);
      // Client.login has already paused the Client ID for 60 s.
      if (signIn?.[1] === "429" && signIn[2] === "busy")
        return {
          ...failed(SIGN_IN_MESSAGES.busy, "clientSecret"),
          code: "busy",
        };
      if (message.includes("(429"))
        return { ...failed(RATE_LIMITED_MESSAGE), code: "busy" };
      if (message.includes("(401")) {
        const reason = signIn?.[2];
        const code =
          reason === "locked" ||
          reason === "expired" ||
          reason === "usage_limit"
            ? reason
            : "rejected";
        return {
          ...failed(SIGN_IN_MESSAGES[code], "clientSecret"),
          code,
        };
      }
      if (message.includes("403"))
        return {
          ...failed(
            "The identity can't read a folder (403). Give its project role read access, or remove the folder.",
            "secretPaths",
          ),
          folders,
        };
      if (message.includes("404"))
        return failed(
          "Infisical doesn't know this project ID or environment slug, or the identity isn't added to the project.",
          "infisicalProjectId",
        );
      return failed(
        savedConfiguration ? GENERIC_FAILURE : GENERIC_FORM_FAILURE,
        "secretPaths",
      );
    } finally {
      if (validation !== client) validation.clear();
    }
  }
  const redactMetadata = <T>(data: T): T =>
    JSON.parse(
      JSON.stringify(data, (_key, value) =>
        typeof value === "string" ? client.redact(value, identities) : value,
      ),
    );
  const scopeLabel = (i: Identity, projects: { id: string; name: string }[]) =>
    i.scope.kind === "global"
      ? "All projects"
      : (projects.find(
          (p) => i.scope.kind === "project" && p.id === i.scope.projectId,
        )?.name ?? "Project");
  // Single flight: a caller whose identities are all covered by the run in
  // progress shares its results; any other caller waits for it, then runs.
  // Repeated clicks therefore never repeat sign-ins (Infisical locks an identity
  // after 3 failures).
  const checking = new Set<string>();
  let checkRun: Promise<Map<string, Check>> | null = null;
  async function runChecks(name?: string): Promise<Check[]> {
    const wanted = () =>
      identities.filter((i) => !name || i.name === name).map((i) => i.name);
    while (checkRun) {
      const results = await checkRun;
      const names = wanted();
      if (names.every((n) => results.has(n)))
        return names.map((n) => results.get(n)!);
    }
    const names = wanted();
    const run = (async () => {
      const results = new Map<string, Check>();
      for (const n of names) checking.add(n);
      invalidate(["identities"]);
      try {
        for (const n of names) {
          if (disposed) break;
          const i = identities.find((x) => x.name === n);
          try {
            if (!i) continue;
            const result = await checkDraft(
              { ...i, clientSecret: "" },
              i.name,
              true,
            );
            if (disposed) break;
            recordCheck(n, result);
            results.set(n, result);
          } finally {
            checking.delete(n);
            // Rows fill in one at a time.
            invalidate(["identities"]);
          }
        }
        if (!name && !disposed)
          await updateGitWarnings(
            identities,
            (i) => results.get(i.name)?.ok === true,
          );
      } finally {
        for (const n of names) checking.delete(n);
        refresh();
      }
      return results;
    })();
    // Waiters only need to know the run ended; failures reach this caller.
    checkRun = run.catch(() => new Map<string, Check>());
    const current = checkRun;
    try {
      const results = await run;
      return names.flatMap((n) => (results.has(n) ? [results.get(n)!] : []));
    } finally {
      if (checkRun === current) checkRun = null;
    }
  }
  async function updateGitWarnings(
    items: Identity[],
    canSignIn?: (i: Identity) => boolean,
  ) {
    try {
      gitWarningsCache = {
        items: await gitWarnings(items, canSignIn),
        checkedAt: new Date().toISOString(),
      };
    } catch {
      bb.log.warn("Infisical git environment diagnostics failed");
    }
    return gitWarningsCache?.items ?? [];
  }
  async function requestIdentityForm(
    action: "add" | "update" | "remove",
    name: string,
    threadId: string,
    projectId?: string | null,
    signal?: AbortSignal,
  ) {
    if (pendingThread)
      return { exitCode: 1, stdout: "Finish or cancel the open form first\n" };
    const existing = identities.find((i) => i.name === name);
    if (action !== "add" && !existing)
      throw Error("Identity not found; run bb infisical identity list");
    pendingThread = threadId;
    try {
      const projects = await bb.sdk.projects.list();
      let defaults: Identity = existing
        ? { ...existing, clientSecret: "" }
        : {
            name: "",
            siteUrl: defaultSite,
            scope: projectId
              ? { kind: "project", projectId }
              : { kind: "global" },
            clientId: "",
            clientSecret: "",
            clientSecretExpiresAt: null,
            infisicalProjectId: "",
            environment: "prod",
            secretPaths: ["/"],
            readable: true,
            autoInject: false,
            gitMappings: [],
          };
      const reopenedNotices: string[] = [];
      const outcome = (stdout: string) => ({
        exitCode: 0,
        stdout,
        ...(reopenedNotices.length
          ? { stderr: reopenedNotices.join("\n") + "\n" }
          : {}),
      });
      let error = "";
      let errors: { field: string; message: string }[] = [];
      while (!signal?.aborted) {
        const answer = await bb.ui.requestInput(
          {
            threadId,
            rendererId: "identity",
            title:
              action === "add"
                ? "Add Infisical identity"
                : `${action === "update" ? "Edit" : "Remove"} identity ${name}`,
            payload: JSON.parse(
              JSON.stringify({
                action,
                defaults,
                projects,
                existingNames: identities.map((i) => i.name),
                firstIdentity: identities.length === 0,
                ...(projectId ? { currentProjectId: projectId } : {}),
                error,
                errors,
                scopeLabel: existing ? scopeLabel(existing, projects) : "",
                lastKeyCount:
                  lastChecks
                    .get(name)
                    ?.folders.reduce((n, f) => n + f.keyCount, 0) ?? null,
              }),
            ),
            presentation: {
              label: {
                pending:
                  `Waiting for you: ${action === "update" ? "edit" : action} Infisical identity`.slice(
                    0,
                    80,
                  ),
                completed: "Identity form submitted",
              },
            },
            describeSubmission: (value) => {
              if (action === "remove")
                return { title: `Submitted removal of ${name}` };
              const raw =
                value && typeof value === "object" && !Array.isArray(value)
                  ? value
                  : {};
              const parsed = identitySchema.safeParse({
                ...raw,
                clientSecret:
                  raw.clientSecret === ""
                    ? existing?.clientSecret
                    : raw.clientSecret,
              });
              if (!parsed.success)
                return { title: "Submitted Infisical identity form" };
              const i = parsed.data;
              const detail = `${scopeLabel(i, projects)} · ${i.environment} · ${i.secretPaths.length} folders · ${i.readable ? "readable" : "run only"} · auto-inject ${i.autoInject ? "on" : "off"} · ${i.gitMappings.length} git mappings`;
              return {
                title: `Submitted Infisical identity ${i.name} (${action})`,
                detail,
                payload: { name: i.name, action, detail },
              };
            },
          },
          { signal },
        );
        if (answer.outcome !== "submitted") return outcome("Cancelled\n");
        errors = [];
        try {
          if (action === "remove") {
            if (
              !answer.value ||
              typeof answer.value !== "object" ||
              Array.isArray(answer.value) ||
              answer.value.confirm !== true
            )
              throw Error("Invalid removal confirmation");
            await store.save(identities.filter((i) => i.name !== name));
          } else {
            const raw =
              answer.value &&
              typeof answer.value === "object" &&
              !Array.isArray(answer.value)
                ? answer.value
                : {};
            const parsed = identitySchema.safeParse({
              ...raw,
              clientSecret:
                raw.clientSecret === ""
                  ? existing?.clientSecret
                  : raw.clientSecret,
            });
            if (!parsed.success) {
              errors = parsed.error.issues.map((issue) => ({
                field: String(issue.path[0] ?? "clientSecret"),
                message:
                  "Check this field. Credentials must be at least 16 characters and appear only in Client Secret; folders must be absolute and non-overlapping.",
              }));
              throw Error(
                "Invalid identity fields. Check credentials, folders and agent permissions.",
              );
            }
            const next = parsed.data;
            if (existing && next.name !== existing.name)
              throw Error("To rename, remove this identity and add it again.");
            if (identities.some((i) => i.name === next.name && i !== existing))
              throw Error("Identity name already exists.");
            const check = await checkDraft(raw, existing?.name);
            if (!check.ok) throw Error(check.message);
            await store.save([
              ...identities.filter((i) => i !== existing),
              next,
            ]);
            recordCheck(next.name, {
              ...check,
              folders: check.folders.map(({ keyNames, ...folder }) => folder),
            });
          }
          client.clear();
          identities = await store.load(defaultSite);
          persistChecks();
          refresh();
          const saved = identities.find(
            (i) =>
              i.name ===
              (existing?.name ?? (answer.value as { name?: string }).name),
          );
          return outcome(
            `${action === "add" ? "Added" : action === "update" ? "Updated" : "Removed"} identity ${saved?.name ?? name}${saved ? `: ${scopeLabel(saved, projects)} · ${saved.environment} · ${saved.secretPaths.length} folders, ${lastChecks.get(saved.name)?.folders.reduce((n, f) => n + f.keyCount, 0) ?? 0} keys · ${saved.clientSecretExpiresAt ? `expires ${expiryDay(saved.clientSecretExpiresAt)}` : "never expires"}` : ""}\n`,
          );
        } catch (e) {
          error =
            e instanceof Error &&
            (/^(To rename|Identity name|Invalid identity)/.test(e.message) ||
              isFixedCheckMessage(e.message))
              ? e.message
              : "Unable to save. Check the fields and try again.";
          reopenedNotices.push(`Identity form reopened: ${error}`);
          if (!errors.length)
            errors = [
              {
                field: /name|rename/.test(error)
                  ? "name"
                  : /^Can't check: Infisical|^Use an http/.test(error)
                    ? "siteUrl"
                    : /folder|keys/.test(error)
                      ? "secretPaths"
                      : "clientSecret",
                message: error,
              },
            ];
          const raw =
            answer.value &&
            typeof answer.value === "object" &&
            !Array.isArray(answer.value)
              ? answer.value
              : {};
          defaults = reopenDefaults(raw, defaults, [
            typeof raw.clientSecret === "string" ? raw.clientSecret : "",
            existing?.clientSecret ?? "",
          ]);
          if (existing) defaults.name = existing.name;
        }
      }
      return outcome("Cancelled\n");
    } finally {
      pendingThread = null;
    }
  }
  /**
   * `canSignIn` limits which identities the auto-inject budget may sign in for;
   * checks.run passes only those whose check just succeeded, so a refused or
   * locked identity is never retried here.
   */
  async function gitWarnings(
    items: Identity[],
    canSignIn: (i: Identity) => boolean = () => true,
  ) {
    const projectIds = [
      ...new Set([
        null,
        ...items.flatMap((i) =>
          i.scope.kind === "project" ? [i.scope.projectId] : [],
        ),
      ]),
    ];
    const warnings = [
      ...new Set(
        (
          await Promise.all(
            projectIds.map(async (projectId) => {
              const selected = applicable(items, projectId);
              const secrets = await autoEntries(
                selected.filter(canSignIn),
                client,
                "diagnostics",
              );
              return gitEnvironment(
                selected,
                (await base).env,
                32 - secrets.length,
                secrets.map((e) => e.name),
              ).warnings;
            }),
          )
        ).flat(),
      ),
    ];
    try {
      const config = await readFile(
        join(homedir(), ".codex", "config.toml"),
        "utf8",
      );
      if (
        /shell_environment_policy/.test(config) &&
        (/ignore_default_excludes\s*=\s*false/.test(config) ||
          /exclude\s*=\s*\[[^\]]*KEY/i.test(config))
      )
        warnings.push(
          "Codex shell_environment_policy may strip GIT_CONFIG_KEY_*; preserve the full git config environment or use bb infisical run -- git …",
        );
    } catch {}
    return warnings;
  }
  bb.rpc.register(contract, {
    "identity.check": ({ draft, existingName, discover }) =>
      checkDraft(draft, existingName, false, discover ?? true),
    // Cheap by design (spec §4): one unauthenticated probe, no sign-in, no wait
    // for the login shell. Git warnings come from the last full check.
    "status.get": async () => {
      const used = [...new Set(identities.map((i) => i.siteUrl))];
      const sites = await Promise.all(
        (used.length ? used : [defaultSite]).map(async (siteUrl) => {
          try {
            return { siteUrl, ok: true, message: await client.probe(siteUrl) };
          } catch {
            return {
              siteUrl,
              ok: false,
              message: `Can't reach Infisical at ${siteUrl}. Check the site URL.`,
            };
          }
        }),
      );
      const down = sites.filter((s) => !s.ok);
      const ok = !down.length;
      const message = ok
        ? sites.length === 1
          ? sites[0].message
          : `${sites.length} Infisical sites reachable`
        : down.length === 1
          ? down[0].message
          : `Can't reach Infisical at ${down.map((s) => s.siteUrl).join(", ")}. Check the site URLs.`;
      return {
        ok,
        message,
        sites,
        checkedAt: new Date().toISOString(),
        env: envState,
        gitWarnings: gitWarningsCache,
      };
    },
    "identities.list": async () => {
      // A failed project lookup only costs project names (shown as "Project").
      const projects = await bb.sdk.projects.list().catch(() => []);
      return redactMetadata({
        invalidCount: store.invalidIdentityCount,
        providers: catalogLoaded ? [...contributedProviders] : null,
        // From stored checks only: opening the view never signs in.
        envMap: buildEnvMap({
          identities,
          checks: realChecks,
          projects,
          // null while the login shell is captured: git shows as pending.
          gitBase: capturedEnv,
        }),
        items: identities.map((i) => ({
          name: i.name,
          siteUrl: i.siteUrl,
          scopeLabel: scopeLabel(i, projects),
          environment: i.environment,
          secretPaths: i.secretPaths,
          readable: i.readable,
          autoInject: i.autoInject,
          expiresAt: i.clientSecretExpiresAt,
          daysUntilExpiry: days(i),
          gitMatches: i.gitMappings.map((m) => m.match),
          // Key names are metadata; the git username stays server-side.
          gitMappings: i.gitMappings.map(({ match, key }) => ({ match, key })),
          lastCheck: lastChecks.get(i.name) ?? null,
          // The last real result, which the keys view is built from.
          keysFrom: realChecks.has(i.name)
            ? {
                ok: realChecks.get(i.name)!.ok,
                checkedAt: realChecks.get(i.name)!.checkedAt,
                hasKeys: !!realChecks.get(i.name)!.keys,
              }
            : null,
          checking: checking.has(i.name),
        })),
      });
    },
    "checks.run": ({ name }) => runChecks(name),
    "identity.openForm": async ({ action, name, threadId }) => {
      const thread = await bb.sdk.threads.get({ threadId });
      // An expected condition: refuse rather than throw, so bb doesn't record
      // it as a plugin failure in the status detail.
      if (action !== "add" && !identities.some((i) => i.name === name))
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: "Identity not found",
        });
      if (pendingThread) return { threadId: pendingThread, busy: true };
      void requestIdentityForm(
        action,
        name ?? "",
        threadId,
        thread.projectId,
      ).catch(() => bb.log.warn("Identity form could not be opened"));
      return { threadId, busy: false };
    },
    "activity.list": async () =>
      (await recentUse(join(store.dir, "run-log.jsonl"))).map((r) => ({
        time:
          typeof r.time === "string" && Number.isFinite(Date.parse(r.time))
            ? r.time
            : new Date(0).toISOString(),
        command: ["run", "get", "list", "git-credential"].includes(
          String(r.command),
        )
          ? String(r.command)
          : "command",
        identities: Array.isArray(r.identities)
          ? r.identities.filter(
              (name): name is string =>
                typeof name === "string" &&
                identities.some((i) => i.name === name),
            )
          : [],
        ...(typeof r.threadId === "string" ? { threadId: r.threadId } : {}),
        exitCode: Number(r.exitCode) || 0,
        ...(typeof r.argv0 === "string"
          ? { argv0: client.redact(r.argv0, identities) }
          : {}),
      })),
  });
  const rows = async (ctx: PluginCliContext, names?: string[]) =>
    Promise.all(
      applicable(identities, ctx.projectId, names).map(async (identity) => ({
        identity,
        secrets: await client.secrets(identity),
      })),
    );
  const options = {
    identity: {
      type: "string" as const,
      repeatable: true as const,
      aliases: ["identities"],
      description: "Select applicable identity (repeatable)",
    },
    json: {
      type: "boolean" as const,
      description: "JSON output / error envelope",
    },
  };
  const safe = (cmd: PluginCliCommand): PluginCliCommand => ({
    ...cmd,
    run: async (input, ctx) => {
      try {
        return await cmd.run(input, ctx);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        const safeMessage = client.redact(msg, identities);
        throw new PluginCliError(
          safeMessage.startsWith("identity ") ||
            /^(Identity|Key|Missing|run |Supply|Invalid|Conflicting|Run |No |Cancelled)/.test(
              safeMessage,
            )
            ? safeMessage
            : "Infisical operation failed; run bb infisical doctor",
          { code: "infisical_error" },
        );
      }
    },
  });
  const commands: Record<string, PluginCliCommand> = {};
  commands.run = safe(
    cliCommand({
      summary: "Run a short command with masked secrets (no dev servers)",
      options: {
        ...options,
        timeout: {
          type: "duration",
          defaultUnit: "s",
          default: 600000,
          min: 1,
          max: 1800000,
          description: "Timeout, default 10m",
        },
      },
      passthrough: true,
      async run(input, ctx) {
        const config = await bb.sdk.system.config();
        if (ctx.threadId) {
          const t = await bb.sdk.threads.get({ threadId: ctx.threadId });
          if (!t.environmentId)
            throw Error("No thread environment; select one first");
          const env = await bb.sdk.environments.get({
            environmentId: t.environmentId,
          });
          checkHost(
            env.hostId ?? "unknown",
            config.primaryHostId ?? "bb server",
          );
          ctx = { ...ctx, cwd: ctx.cwd ?? env.path ?? undefined };
        }
        const r = await rows(ctx, input.options.identity);
        const m = merge(r);
        const mask = client.mask(r);
        const { env: baseEnv } = await base;
        const git = gitEnvironment(
          r.map((x) => x.identity),
          baseEnv,
          Infinity,
          [],
          input.options.identity,
        );
        const result = await run(
          [...input.passthrough],
          {
            ...baseEnv,
            ...m.values,
            ...git.env,
            ...(ctx.threadId ? { BB_THREAD_ID: ctx.threadId } : {}),
            ...(ctx.projectId ? { BB_PROJECT_ID: ctx.projectId } : {}),
          },
          {
            cwd: ctx.cwd,
            timeout: input.options.timeout!,
            signal: ctx.signal,
            mask,
          },
        );
        result.stderr += mask([...m.warnings, ...git.warnings].join("\n"));
        await audit({
          command: "run",
          identities: r.map((x) => x.identity.name),
          argv0: mask(input.passthrough[0] ?? ""),
          exitCode: result.exitCode,
          threadId: ctx.threadId,
          projectId: ctx.projectId,
        });
        return result;
      },
    }),
  );
  commands.get = safe(
    cliCommand({
      summary: "Read one key (readable identities only)",
      options,
      positionals: [
        { name: "NAME", required: true, description: "Secret name" },
      ],
      async run(input, ctx) {
        const r = await rows(ctx, input.options.identity);
        const value = getValue(merge(r), input.positionals.NAME);
        await audit({
          command: "get",
          identities: r.map((x) => x.identity.name),
          exitCode: 0,
          threadId: ctx.threadId,
          projectId: ctx.projectId,
        });
        return { exitCode: 0, stdout: value + "\n" };
      },
    }),
  );
  commands.list = safe(
    cliCommand({
      summary: "List identities and key names, never values",
      aliases: ["ls"],
      options,
      async run(input, ctx) {
        const r = await rows(ctx, input.options.identity);
        const m = merge(r);
        const data = r.map((x) => ({
          ...metadata(x.identity),
          keys: Object.keys(x.secrets)
            .filter((k) => envName(k) in m.values)
            .map(envName),
          keyAliases: Object.keys(x.secrets)
            .filter((k) => envName(k) in m.values)
            .map(keyLabel),
        }));
        const mask = client.mask(r);
        const warnings = [...m.warnings];
        const auto = merge(r.filter((x) => x.identity.autoInject));
        if (Object.keys(auto.values).length > 32)
          warnings.push("Auto-inject limited to first 32 entries");
        warnings.push(
          ...gitEnvironment(
            r.map((x) => x.identity),
            (await base).env,
            32 - Math.min(32, Object.keys(auto.values).length),
            Object.keys(auto.values).slice(0, 32),
          ).warnings,
        );
        return {
          exitCode: 0,
          stdout:
            JSON.stringify(
              { identities: data, warnings },
              (_key, value) =>
                typeof value === "string" ? mask(value) : value,
              input.options.json ? undefined : 2,
            ) + "\n",
        };
      },
    }),
  );
  for (const action of ["get", "store", "erase"])
    commands[`git-credential ${action}`] = safe(
      cliCommand({
        summary: `Git credential ${action}; invoked by agent git configuration`,
        options: {
          ...options,
          protocol: { type: "string", description: "Git protocol" },
          host: { type: "string", description: "Git host" },
          path: { type: "string", description: "Git repository path" },
        },
        async run(input, ctx) {
          if (action !== "get") return { exitCode: 0 };
          if (
            input.options.protocol !== "https" &&
            input.options.protocol !== "http"
          )
            return { exitCode: 0, stdout: "quit=1\n" };
          const r = await rows(ctx, input.options.identity);
          const stdout = credential(
            r,
            input.options.host ?? "",
            input.options.path ?? "",
          );
          await audit({
            command: "git-credential",
            identities: r.map((x) => x.identity.name),
            exitCode: 0,
            threadId: ctx.threadId,
            projectId: ctx.projectId,
          });
          return { exitCode: 0, stdout };
        },
      }),
    );
  commands.doctor = safe(
    cliCommand({
      summary: "Check connectivity, folder access and expiry",
      options: {
        ...options,
        "refresh-env": {
          type: "boolean",
          description: "Recapture login-shell env",
        },
        "uninstall-git-helper": {
          type: "boolean",
          description: "Remove only Infisical git helper entries",
        },
      },
      async run(input, ctx) {
        if (input.options["refresh-env"]) base = startCapture();
        const helperChecks: {
          check: string;
          status: "warn";
          detail: string;
        }[] = [];
        let helperMessage = "";
        try {
          const config = await bb.sdk.system.config();
          let hostId = config.primaryHostId;
          if (ctx.threadId) {
            const t = await bb.sdk.threads.get({ threadId: ctx.threadId });
            if (!t.environmentId)
              throw Error("No thread environment; select one first");
            hostId = (
              await bb.sdk.environments.get({ environmentId: t.environmentId })
            ).hostId;
          }
          if (!hostId) throw Error("No invoking machine; run from a thread");
          const action = input.options["uninstall-git-helper"]
            ? "uninstallGitHelper"
            : "gitHelperStatus";
          const result = await host.call(
            action,
            { prefixes: [] },
            { hostId, signal: ctx.signal },
          );
          if (action === "uninstallGitHelper")
            helperMessage = "Infisical git helper entries removed\n";
          helperChecks.push(
            ...result.warnings.map((detail) => ({
              check: "git-helper",
              status: "warn" as const,
              detail,
            })),
          );
        } catch (error) {
          if (input.options["uninstall-git-helper"]) throw error;
          helperChecks.push({
            check: "git-helper",
            status: "warn",
            detail:
              "Cannot inspect invoking machine git helpers; run doctor from a thread with a host",
          });
        }
        const diagnosed = applicable(
          identities,
          ctx.projectId,
          input.options.identity,
        );
        helperChecks.push(
          ...(diagnosed.length === identities.length
            ? await updateGitWarnings(identities)
            : await gitWarnings(diagnosed)
          ).map((detail) => ({
            check: "git-environment",
            status: "warn" as const,
            detail,
          })),
        );
        try {
          const { stdout } = await promisify(execFile)("git", ["--version"]);
          const version = stdout.match(/(\d+)\.(\d+)/);
          if (
            !version ||
            Number(version[1]) < 2 ||
            (Number(version[1]) === 2 && Number(version[2]) < 31)
          )
            helperChecks.push({
              check: "git-version",
              status: "warn",
              detail: "Agent git environment requires git >= 2.31 on each host",
            });
        } catch {
          helperChecks.push({
            check: "git-version",
            status: "warn",
            detail: "Cannot check server git version; git >= 2.31 is required",
          });
        }
        const selected = applicable(
          identities,
          ctx.projectId,
          input.options.identity,
        );
        const projects = await bb.sdk.projects.list();
        const { captured } = await base;
        const r = await doctor(
          selected,
          client,
          captured,
          (identity) => scopeLabel(identity, projects),
          defaultSite,
        );
        r.checks.push(...helperChecks);
        r.stdout +=
          helperMessage +
          helperChecks.map((c) => `warn: ${c.detail}\n`).join("");
        for (const check of r.identityChecks) {
          const { identity, ...result } = check;
          const i = identities.find((x) => x.name === identity);
          const pause = i ? client.pauses(i).get(i) : undefined;
          recordCheck(
            identity,
            result.code && pause
              ? {
                  ...result,
                  message:
                    pause.reason === "locked"
                      ? lockedWaitMessage(pause.until - Date.now())
                      : pausedMessage(pause),
                  field: "clientSecret",
                }
              : result,
          );
        }
        refresh();
        if (input.options.json)
          return {
            exitCode: store.invalidIdentityCount ? 1 : r.exitCode,
            stdout:
              JSON.stringify({
                ok: r.exitCode === 0 && !store.invalidIdentityCount,
                checks: [
                  ...r.checks,
                  ...(store.invalidIdentityCount
                    ? [
                        {
                          check: "storage",
                          status: "fail",
                          detail: `${store.invalidIdentityCount} invalid stored identities skipped; ask the user to repair identities.json`,
                        },
                      ]
                    : []),
                ],
              }) + "\n",
          };
        if (store.invalidIdentityCount) {
          return {
            ...r,
            exitCode: 1,
            stdout: `${r.stdout}${store.invalidIdentityCount} invalid stored identities skipped; ask the user to repair identities.json\n`,
          };
        }
        return r;
      },
    }),
  );
  commands["identity list"] = cliCommand({
    summary: "List identity metadata",
    aliases: ["identities"],
    options: { json: options.json },
    async run(input) {
      await runChecks();
      const projects = await bb.sdk.projects.list();
      const withKeys = (i: Identity) => ({
        ...metadata(i),
        keyAliases:
          lastChecks
            .get(i.name)
            ?.folders.flatMap((f) => f.keyNames ?? [])
            .map(keyLabel) ?? [],
      });
      return {
        exitCode: 0,
        stdout: input.options.json
          ? JSON.stringify(redactMetadata(identities.map(withKeys)), null, 2) +
            "\n"
          : [
              "NAME  SITE  SCOPE  ENV  FOLDERS  ACCESS  EXPIRES  KEYS",
              ...identities.map(
                (i) =>
                  `${i.name}  ${i.siteUrl}  ${scopeLabel(i, projects)}  ${i.environment}  ${i.secretPaths.join(", ")}  ${i.readable ? "readable" : "run only"}  ${i.clientSecretExpiresAt ? expiryDay(i.clientSecretExpiresAt) : "never expires"}  ${withKeys(i).keyAliases.join(", ")}`,
              ),
            ].join("\n") + "\n",
      };
    },
  });
  for (const action of ["add", "update", "remove"] as const)
    commands[`identity ${action}`] = safe(
      cliCommand({
        summary: `${action} identity through a composer form the user submits`,
        positionals:
          action === "add"
            ? []
            : [{ name: "name", required: true, description: "Identity name" }],
        async run(input, ctx) {
          if (!ctx.threadId)
            throw Error(
              "Run this command from a bb thread to open the identity form",
            );
          return requestIdentityForm(
            action,
            String(input.positionals.name ?? ""),
            ctx.threadId,
            ctx.projectId,
            ctx.signal,
          );
        },
      }),
    );
  bb.cli.register(
    defineCli({
      name: "infisical",
      summary: "Centrally managed secrets and masked commands",
      commands,
    }),
  );
  bb.agents.contributeInstructions((ctx) =>
    applicable(identities, ctx.projectId).length
      ? "Use bb infisical run -- <cmd> for credentials; bb infisical list shows keys. Never paste values into files, commits, PRs or messages. Never ask the user to paste secrets."
      : null,
  );
  const notices = new Map<string, number>();
  const providerEnv: Parameters<
    BbPluginApi["providers"]["experimental_contributeEnv"]
  >[1] = async (ctx) => {
    const selected = applicable(identities, ctx.projectId);
    const secrets = await autoEntries(selected, client, ctx.threadId, (i) => {
      bb.log.warn(
        `Infisical identity ${i.name}: auto-inject unavailable; run doctor`,
      );
      if ((notices.get(i.name) ?? 0) < Date.now() - 3600000) {
        notices.set(i.name, Date.now());
        void notify(
          `Identity ${i.name}: auto-inject failed; run bb infisical doctor`,
          ctx.threadId ?? undefined,
        );
      }
    });
    // Only git mappings need the login-shell env (GIT_CONFIG_COUNT numbering
    // appends after it), so secrets never wait on a slow capture.
    if (!ctx.threadId || !selected.some((i) => i.gitMappings.length))
      return secrets;
    const git = gitEnvironment(
      selected,
      (await base).env,
      32 - secrets.length,
      secrets.map((e) => e.name),
    );
    return [
      ...secrets,
      ...Object.entries(git.env).map(([name, value]) => ({
        name,
        value,
        reason: "Infisical agent git configuration (no token)",
      })),
    ];
  };
  const contributeEnv = (providerId: string) => {
    if (disposed || contributedProviders.has(providerId)) return;
    try {
      bb.providers.experimental_contributeEnv(providerId, providerEnv);
      contributedProviders.add(providerId);
    } catch {
      // One refused id (e.g. a discarded plugin handle) must not stop the rest.
      bb.log.warn(
        `Infisical auto-inject registration failed for provider ${providerId}`,
      );
    }
  };
  for (const providerId of ["claude-code", "codex", "pi"])
    contributeEnv(providerId);
  // Not awaited: during server boot bb answers the provider catalog only after
  // every plugin has loaded, and plugins load one at a time, so awaiting it here
  // deadlocks until bb's 30s load timeout. bb reads env contributors by provider
  // id at resolve time, so ids registered after setup returns still apply.
  void bb.sdk.providers
    .catalog()
    .then(
      (catalog) => {
        for (const provider of catalog) contributeEnv(provider.id);
        catalogLoaded = true;
        if (!disposed) bb.rpc.experimental_invalidate(["identities"]);
      },
      () => {
        if (!disposed)
          bb.log.warn(
            "Infisical provider catalog unavailable; auto-inject covers claude-code, codex and pi until the plugin reloads",
          );
      },
    )
    .catch(() => {
      if (!disposed)
        bb.log.warn("Infisical could not read the provider catalog response");
    });
  bb.background.schedule("expiry", "0 9 * * *", async () => {
    await runChecks();
    for (const i of identities)
      if (i.clientSecretExpiresAt !== null && [0, 14].includes(days(i)!))
        await notify(
          `Infisical identity ${i.name} client secret expires on ${expiryDay(i.clientSecretExpiresAt)}; run bb infisical identity update ${i.name}`,
        );
  });
}

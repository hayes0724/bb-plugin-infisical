// "Keys and where they go": for each bb project view, every key the last
// successful saved-configuration checks found, and what run/get, auto-inject
// and the agent git environment do with it. Pure: no sign-in, no values. It
// calls the same applicable(), merge() and gitEnvironment() the plugin runs, so
// precedence, the 32-key auto-inject limit and the git budget cannot drift
// (tests/env-map.test.ts compares it with them).
import {
  applicable,
  envName as aliasOf,
  merge,
  type Identity,
  type Row,
} from "./engine";
import { gitEnvironment } from "./git-env";
import type { Check, EnvMapRow, EnvMapScope, KeyDetail } from "./contracts";

const MAX_AUTO_INJECT = 32;

type Conflict = EnvMapScope["conflicts"][number];
/** Same-scope-kind identities that load the same converted name: merge() throws. */
function collisions(rows: Row[], keys: Map<string, KeyDetail[]>) {
  const found: Array<{ key: string; identities: string[] }> = [];
  for (const kind of ["global", "project"] as const) {
    const byKey = new Map<string, string[]>();
    for (const row of rows) {
      if (row.identity.scope.kind !== kind) continue;
      for (const k of keys.get(row.identity.name) ?? [])
        if (k.state === "loaded")
          byKey.set(k.alias, [
            ...(byKey.get(k.alias) ?? []),
            row.identity.name,
          ]);
    }
    for (const [key, names] of byKey)
      if (names.length > 1) found.push({ key, identities: names });
  }
  return found;
}
/** merge() owners, leaving out keys that collide (where merge() would throw). */
function owners(rows: Row[], blocked: Set<string>) {
  const result = merge(
    rows.map((row) => ({
      identity: row.identity,
      secrets: Object.fromEntries(
        Object.entries(row.secrets).filter(
          ([name]) => !blocked.has(`${row.identity.name}\0${name}`),
        ),
      ),
    })),
  );
  return {
    owners: result.owners,
    order: Object.keys(result.values),
  };
}

function view(
  projectId: string | null,
  label: string,
  identities: Identity[],
  checks: ReadonlyMap<string, Check | undefined>,
  gitBase: NodeJS.ProcessEnv | null,
): EnvMapScope {
  const selected = applicable(identities, projectId);
  const keys = new Map<string, KeyDetail[]>();
  const unchecked: string[] = [];
  for (const i of selected) {
    const check = checks.get(i.name);
    if (check?.ok && check.keys) keys.set(i.name, check.keys);
    else unchecked.push(i.name);
  }
  // The same secrets objects Client.secrets returns: key filter applied, order kept.
  const rows: Row[] = selected
    .filter((i) => keys.has(i.name))
    .map((identity) => ({
      identity,
      secrets: Object.fromEntries(
        keys
          .get(identity.name)!
          .filter((k) => k.state !== "filtered")
          .map((k) => [k.name, ""]),
      ),
    }));
  const blockedBy = (found: Array<{ key: string; identities: string[] }>) =>
    new Set(
      found.flatMap((c) =>
        c.identities.flatMap((name) =>
          (keys.get(name) ?? [])
            .filter((k) => k.alias === c.key)
            .map((k) => `${name}\0${k.name}`),
        ),
      ),
    );
  const runConflicts = collisions(rows, keys);
  const run = owners(rows, blockedBy(runConflicts));
  // Auto-inject: only readable opt-in identities, in applicable() order.
  const autoRows = rows.filter(
    (r) => r.identity.autoInject && r.identity.readable,
  );
  const agentConflicts = collisions(autoRows, keys);
  // autoEntries injects nothing when merge() throws.
  const auto = agentConflicts.length
    ? { owners: {} as Record<string, Identity>, order: [] as string[] }
    : owners(autoRows, new Set());
  const injected = auto.order.slice(0, MAX_AUTO_INJECT);
  const git = gitEnvironment(
    selected,
    gitBase ?? {},
    MAX_AUTO_INJECT - injected.length,
    injected,
  );
  // Captured git config shifts the budget, so don't guess before it settles.
  const gitStatus =
    gitBase === null
      ? ("pending" as const)
      : Object.keys(git.env).length
        ? ("ok" as const)
        : ("omitted" as const);
  const runBlocked = new Set(runConflicts.map((c) => c.key));
  const agentsBlocked = new Set(agentConflicts.map((c) => c.key));
  const result: EnvMapRow[] = [];
  for (const row of rows) {
    const i = row.identity;
    const optedIn = i.autoInject && i.readable;
    for (const k of keys.get(i.name)!) {
      const owner = run.owners[k.alias];
      const state: EnvMapRow["state"] =
        k.state === "filtered"
          ? "filtered"
          : k.state !== "loaded"
            ? "skipped"
            : runBlocked.has(k.alias) &&
                runConflicts.some(
                  (c) => c.key === k.alias && c.identities.includes(i.name),
                )
              ? "conflict"
              : owner && owner.name !== i.name
                ? "overridden"
                : "active";
      const agents: EnvMapRow["agents"] =
        !optedIn || k.state !== "loaded"
          ? "off"
          : agentConflicts.length
            ? agentsBlocked.has(k.alias)
              ? "conflict"
              : "off"
            : auto.owners[k.alias]?.name !== i.name
              ? "off"
              : injected.includes(k.alias)
                ? "injected"
                : "capped";
      result.push({
        key: k.alias,
        original: k.name,
        identity: i.name,
        folder: k.folder,
        ...(k.importedFrom ? { importedFrom: k.importedFrom } : {}),
        state,
        ...(k.state === "protected" || k.state === "empty"
          ? { reason: k.state }
          : {}),
        ...(state === "overridden"
          ? { overriddenBy: { identity: owner!.name, scope: label } }
          : {}),
        agents,
        access: i.readable ? "run/get" : "run only",
        git: i.gitMappings
          .filter((m) => aliasOf(m.key) === k.alias)
          .map((m) => ({ match: m.match, status: gitStatus })),
      });
    }
  }
  const conflicts: Conflict[] = [
    ...runConflicts.map((c) => ({ ...c, affects: "run" as const })),
    ...agentConflicts.map((c) => ({ ...c, affects: "agents" as const })),
  ];
  return {
    id: projectId ?? "none",
    label,
    rows: result,
    unchecked,
    conflicts,
    gitWarnings: gitBase === null ? [] : git.warnings,
  };
}

/**
 * Views: "any" (every identity's keys; global keys note where a project
 * identity overrides them), one per bb project that has its own identities,
 * and "none" (global identities only).
 */
export function buildEnvMap({
  identities,
  checks,
  projects,
  gitBase,
}: {
  identities: Identity[];
  checks: ReadonlyMap<string, Check | undefined>;
  projects: ReadonlyArray<{ id: string; name: string }>;
  /** The settled login-shell env; null while it is still being captured. */
  gitBase: NodeJS.ProcessEnv | null;
}): EnvMapScope[] {
  const projectIds = [
    ...new Set(
      identities.flatMap((i) =>
        i.scope.kind === "project" ? [i.scope.projectId] : [],
      ),
    ),
  ];
  const label = (id: string) =>
    projects.find((p) => p.id === id)?.name ?? "Project";
  const perProject = projectIds.map((id) =>
    view(id, label(id), identities, checks, gitBase),
  );
  const none = view(null, "No project", identities, checks, gitBase);
  const anyRows: EnvMapRow[] = [];
  for (const row of none.rows) {
    const elsewhere = perProject
      .map((p) =>
        p.rows.find(
          (r) =>
            r.identity === row.identity &&
            r.original === row.original &&
            r.state === "overridden",
        ),
      )
      .find(Boolean);
    anyRows.push(
      row.state === "active" && elsewhere
        ? {
            ...row,
            state: "overridden",
            overriddenBy: elsewhere.overriddenBy,
          }
        : row,
    );
  }
  for (const i of identities)
    if (i.scope.kind === "project") {
      const own = perProject.find(
        (p) => i.scope.kind === "project" && p.id === i.scope.projectId,
      );
      anyRows.push(...(own?.rows.filter((r) => r.identity === i.name) ?? []));
    }
  const unique = <T>(items: T[]) => [
    ...new Map(items.map((x) => [JSON.stringify(x), x])).values(),
  ];
  const all = [none, ...perProject];
  const any: EnvMapScope = {
    id: "any",
    label: "Any project",
    rows: anyRows,
    unchecked: identities
      .map((i) => i.name)
      .filter((name) => all.some((s) => s.unchecked.includes(name))),
    conflicts: unique(all.flatMap((s) => s.conflicts)),
    gitWarnings: unique(all.flatMap((s) => s.gitWarnings)),
  };
  return [any, ...perProject, none];
}

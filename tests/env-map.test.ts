// "Keys and where they go" must say exactly what run/get, auto-inject and the
// agent git environment do. These tests compare buildEnvMap against the real
// merge(), autoEntries() and gitEnvironment() over generated identities.
import { expect, test } from "vitest";
import {
  applicable,
  autoEntries,
  describeKeys,
  envName,
  merge,
  type Identity,
  type KeySource,
  type Row,
} from "../src/engine";
import { gitEnvironment } from "../src/git-env";
import { buildEnvMap } from "../src/env-map";
import type { Check, EnvMapScope } from "../src/contracts";

const projects = [
  { id: "p1", name: "infra" },
  { id: "p2", name: "work" },
];
const base = (name: string, patch: Partial<Identity> = {}): Identity => ({
  name,
  siteUrl: "https://infisical.example.test",
  scope: { kind: "global" },
  clientId: `client-${name}`,
  clientSecret: `fixture-client-secret-${name}`,
  clientSecretExpiresAt: null,
  infisicalProjectId: "if",
  environment: "prod",
  secretPaths: ["/"],
  readable: true,
  autoInject: false,
  gitMappings: [],
  ...patch,
});
const okCheck = (i: Identity, sources: KeySource[]): Check => ({
  ok: true,
  checkedAt: new Date().toISOString(),
  message: "Sign-in and folder access OK",
  folders: [],
  warnings: [],
  keys: describeKeys(i, sources),
});
/** What Client.secrets returns for these sources: the key filter applied. */
const fetched = (i: Identity, sources: KeySource[]) =>
  Object.fromEntries(
    describeKeys(i, sources)
      .filter((k) => k.state !== "filtered")
      .map((k) => [k.name, `value-${i.name}-${k.name}`]),
  );
const scope = (map: EnvMapScope[], id: string) => map.find((s) => s.id === id)!;

/** Reference: what the plugin really does for one bb project. */
async function reference(
  identities: Identity[],
  sources: Map<string, KeySource[]>,
  projectId: string | null,
) {
  const selected = applicable(identities, projectId);
  const rows: Row[] = selected.map((identity) => ({
    identity,
    secrets: fetched(identity, sources.get(identity.name) ?? []),
  }));
  let owners: Record<string, string> | null = null;
  try {
    owners = Object.fromEntries(
      Object.entries(merge(rows).owners).map(([k, i]) => [k, i.name]),
    );
  } catch {}
  const client = {
    secrets: async (i: Identity) => rows.find((r) => r.identity === i)!.secrets,
  };
  const injected = await autoEntries(selected, client, "thread");
  const git = gitEnvironment(
    selected,
    {},
    32 - injected.length,
    injected.map((e) => e.name),
  );
  return { owners, injected: injected.map((e) => e.name), git };
}

function compare(
  map: EnvMapScope[],
  id: string,
  identities: Identity[],
  ref: Awaited<ReturnType<typeof reference>>,
) {
  const view = scope(map, id);
  if (ref.owners === null)
    expect(view.conflicts.some((c) => c.affects === "run")).toBe(true);
  else {
    const active = Object.fromEntries(
      view.rows
        .filter((r) => r.state === "active")
        .map((r) => [r.key, r.identity]),
    );
    expect(active).toEqual(ref.owners);
  }
  // Same set; row order follows identities, injection order follows merge().
  expect(
    view.rows
      .filter((r) => r.agents === "injected")
      .map((r) => r.key)
      .sort(),
  ).toEqual([...ref.injected].sort());
  const gitOk = view.rows.some((r) => r.git.some((g) => g.status === "ok"));
  expect(gitOk).toBe(Object.keys(ref.git.env).length > 0);
  for (const row of view.rows)
    expect(row.access).toBe(
      identities.find((i) => i.name === row.identity)!.readable
        ? "run/get"
        : "run only",
    );
}

test("describeKeys labels keys like Client.secrets and merge()", () => {
  const i = base("a", { keys: ["api-key", "path", "--"] });
  const keys = describeKeys(i, [
    { name: "api-key", folder: "/" },
    { name: "other", folder: "/sub" },
    { name: "path", folder: "/" },
    { name: "--", folder: "/" },
  ]);
  expect(keys.map((k) => [k.alias, k.state])).toEqual([
    ["API_KEY", "loaded"],
    ["OTHER", "filtered"],
    ["PATH", "protected"],
    ["__", "empty"],
  ]);
  expect(describeKeys(i, [{ name: "x", folder: "/" }], () => true)).toEqual([]);
});

test("overrides, skips, filters, the 32-key cap and git all match the real code", async () => {
  const many = Array.from({ length: 34 }, (_, n) => ({
    name: `bulk_${n}`,
    folder: "/bulk",
  }));
  const global = base("global-id", {
    autoInject: true,
    gitMappings: [{ match: "git.test/team", key: "token", username: "x" }],
  });
  const project = base("project-id", {
    scope: { kind: "project", projectId: "p1" },
    autoInject: true,
    keys: ["token", "path", ...many.map((m) => m.name)],
  });
  const runOnly = base("run-only", { readable: false });
  const identities = [global, project, runOnly];
  const sources = new Map<string, KeySource[]>([
    [
      "global-id",
      [
        { name: "token", folder: "/gitea" },
        {
          name: "shared",
          folder: "/",
          importedFrom: { environment: "prod", path: "/common" },
        },
      ],
    ],
    [
      "project-id",
      [
        { name: "token", folder: "/ci" },
        { name: "path", folder: "/ci" },
        { name: "ignored", folder: "/ci" },
        ...many,
      ],
    ],
    ["run-only", [{ name: "deploy", folder: "/" }]],
  ]);
  const checks = new Map(
    identities.map((i) => [i.name, okCheck(i, sources.get(i.name)!)]),
  );
  const map = buildEnvMap({ identities, checks, projects, gitBase: {} });
  expect(map.map((s) => [s.id, s.label])).toEqual([
    ["any", "Any project"],
    ["p1", "infra"],
    ["none", "No project"],
  ]);
  for (const [id, projectId] of [
    ["none", null],
    ["p1", "p1"],
  ] as const)
    compare(
      map,
      id,
      identities,
      await reference(identities, sources, projectId),
    );
  const p1 = scope(map, "p1");
  const row = (identity: string, key: string) =>
    p1.rows.find((r) => r.identity === identity && r.key === key)!;
  expect(row("global-id", "TOKEN")).toMatchObject({
    state: "overridden",
    overriddenBy: { identity: "project-id", scope: "infra" },
  });
  expect(row("project-id", "TOKEN")).toMatchObject({
    state: "active",
    agents: "injected",
    git: [],
  });
  expect(row("project-id", "PATH")).toMatchObject({
    state: "skipped",
    reason: "protected",
  });
  expect(row("project-id", "IGNORED").state).toBe("filtered");
  // TOKEN, SHARED and 34 bulk keys reach agents: 36 - 32 = 4 are capped.
  expect(
    p1.rows.filter((r) => r.agents === "capped").map((r) => r.key),
  ).toEqual(["BULK_30", "BULK_31", "BULK_32", "BULK_33"]);
  expect(row("global-id", "SHARED").importedFrom).toEqual({
    environment: "prod",
    path: "/common",
  });
  expect(row("run-only", "DEPLOY")).toMatchObject({
    access: "run only",
    agents: "off",
  });
  // Outside the project the global token wins and is the git password.
  const none = scope(map, "none");
  expect(
    none.rows.find((r) => r.identity === "global-id" && r.key === "TOKEN"),
  ).toMatchObject({
    state: "active",
    git: [{ match: "git.test/team", status: expect.any(String) }],
  });
  // Any project: global rows note where they are overridden.
  const any = scope(map, "any");
  expect(
    any.rows.find((r) => r.identity === "global-id" && r.key === "TOKEN"),
  ).toMatchObject({
    state: "overridden",
    overriddenBy: { identity: "project-id", scope: "infra" },
  });
  expect(any.rows.filter((r) => r.identity === "project-id").length).toBe(
    sources.get("project-id")!.length,
  );
});

test("same-scope collisions are conflicts, exactly when merge() throws", async () => {
  const a = base("a", { autoInject: true });
  const b = base("b", { autoInject: true });
  const identities = [a, b];
  const sources = new Map<string, KeySource[]>([
    ["a", [{ name: "api-key", folder: "/a" }]],
    [
      "b",
      [
        { name: "API_KEY", folder: "/b" },
        { name: "solo", folder: "/b" },
      ],
    ],
  ]);
  const checks = new Map(
    identities.map((i) => [i.name, okCheck(i, sources.get(i.name)!)]),
  );
  const map = buildEnvMap({ identities, checks, projects, gitBase: {} });
  const ref = await reference(identities, sources, null);
  expect(ref.owners).toBeNull();
  compare(map, "none", identities, ref);
  expect(scope(map, "none").conflicts).toEqual([
    { key: "API_KEY", identities: ["a", "b"], affects: "run" },
    { key: "API_KEY", identities: ["a", "b"], affects: "agents" },
  ]);
  expect(
    scope(map, "none").rows.filter((r) => r.state === "conflict"),
  ).toHaveLength(2);
});

test("identities without a successful check are listed, not guessed", () => {
  const checked = base("checked");
  const never = base("never");
  const failed = base("failed");
  const map = buildEnvMap({
    identities: [checked, never, failed],
    checks: new Map<string, Check>([
      ["checked", okCheck(checked, [{ name: "k", folder: "/" }])],
      [
        "failed",
        {
          ok: false,
          checkedAt: new Date().toISOString(),
          message: "Infisical rejected the sign-in",
          folders: [],
          warnings: [],
        },
      ],
    ]),
    projects,
    gitBase: {},
  });
  expect(scope(map, "none").unchecked).toEqual(["never", "failed"]);
  expect(scope(map, "none").rows.map((r) => r.key)).toEqual(["K"]);
});

test("git config already in the login shell shrinks the budget like the provider does", async () => {
  const keys = Array.from({ length: 31 }, (_, n) => ({
    name: `k${n}`,
    folder: "/",
  }));
  const i = base("g", {
    autoInject: true,
    gitMappings: [{ match: "git.test/team", key: "k0", username: "x" }],
  });
  const checks = new Map([[i.name, okCheck(i, keys)]]);
  const gitBase = { GIT_CONFIG_COUNT: "0" };
  const map = buildEnvMap({ identities: [i], checks, projects, gitBase });
  const injected = Object.keys(
    merge([{ identity: i, secrets: fetched(i, keys) }]).values,
  ).slice(0, 32);
  const git = gitEnvironment([i], gitBase, 32 - injected.length, injected);
  expect(Object.keys(git.env)).toEqual([]);
  const row = scope(map, "none").rows.find((r) => r.key === "K0")!;
  expect(row.git).toEqual([{ match: "git.test/team", status: "omitted" }]);
  expect(scope(map, "none").gitWarnings).toEqual(git.warnings);
});

// Seeded generator: many shapes, same answers as the real code.
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
test("generated identities: buildEnvMap agrees with merge, autoEntries and gitEnvironment", async () => {
  const pool = [
    "api-key",
    "API_KEY",
    "token",
    "path",
    "ld.preload",
    "--",
    "db.url",
    "Db-Url",
    ...Array.from({ length: 40 }, (_, n) => `k${n}`),
  ];
  for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed);
    const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
    const count = 1 + Math.floor(r() * 4);
    const identities: Identity[] = [];
    const sources = new Map<string, KeySource[]>();
    for (let n = 0; n < count; n++) {
      const readable = r() < 0.8;
      const names = new Map<string, string>();
      const size = Math.floor(r() * 30);
      for (let k = 0; k < size; k++) {
        const name = pick(pool);
        if (!names.has(envName(name))) names.set(envName(name), name);
      }
      const list = [...names.values()];
      const identity = base(`id${n}`, {
        scope:
          r() < 0.5
            ? { kind: "global" }
            : { kind: "project", projectId: pick(["p1", "p2"]) },
        readable,
        autoInject: readable && r() < 0.6,
        ...(r() < 0.3 && list.length
          ? { keys: list.filter(() => r() < 0.6) }
          : {}),
        gitMappings:
          r() < 0.4 && list.length
            ? [{ match: `git.test/o${n}`, key: pick(list), username: "x" }]
            : [],
      });
      if (identity.keys?.length === 0) delete identity.keys;
      identities.push(identity);
      sources.set(
        identity.name,
        list.map((name) => ({ name, folder: pick(["/", "/a", "/b"]) })),
      );
    }
    const checks = new Map(
      identities.map((i) => [i.name, okCheck(i, sources.get(i.name)!)]),
    );
    const map = buildEnvMap({ identities, checks, projects, gitBase: {} });
    for (const projectId of [null, "p1", "p2"]) {
      const id = projectId ?? "none";
      if (!map.some((s) => s.id === id)) continue;
      compare(
        map,
        id,
        identities,
        await reference(identities, sources, projectId),
      );
    }
  }
});

// Server side of "Keys and where they go": saved-configuration checks record
// each key's folder, import source and state (names only), the summary keeps
// them across restarts, and identities.list builds the map without signing in.
import { afterEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import plugin from "../server";
import { Store, type Identity } from "../src/engine";
import type { Check, EnvMapScope } from "../src/contracts";
import { tempDir } from "./temp";
import { isolatedGitEnv } from "./git-env";

vi.mock("../src/environment", () => ({
  captureEnv: async () => ({ env: isolatedGitEnv(), captured: true }),
}));

const SECRET = "fixture-client-secret-value";
const VALUE = "fixture-secret-value-never-shown";
// The site of the latest load(); each fixture listens on a new port.
let site = "http://unset.invalid";
const identity: Identity = {
  name: "infra",
  /** A getter, so `{ ...identity }` drafts target the live fixture. */
  get siteUrl() {
    return site;
  },
  scope: { kind: "global" },
  clientId: "client",
  clientSecret: SECRET,
  clientSecretExpiresAt: null,
  infisicalProjectId: "if-project",
  environment: "prod",
  secretPaths: ["/apps/**"],
  readable: true,
  autoInject: true,
  keys: ["gitea-token", "shared", "path"],
  gitMappings: [
    { match: "git.test/bb", key: "gitea-token", username: "x-access-token" },
  ],
};

let disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

async function infisical() {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("/login"))
      return res.end(
        JSON.stringify({ accessToken: "fixture-token", expiresIn: 300 }),
      );
    res.end(
      JSON.stringify({
        secrets: [
          {
            secretKey: "gitea-token",
            secretValue: VALUE,
            secretPath: "/apps/gitea",
          },
          { secretKey: "path", secretValue: VALUE, secretPath: "/apps" },
          { secretKey: "unlisted", secretValue: VALUE, secretPath: "/apps" },
          { secretKey: `x_${SECRET}`, secretValue: VALUE, secretPath: "/apps" },
        ],
        imports: [
          {
            secretPath: "/common",
            environment: "shared-env",
            secrets: [{ secretKey: "shared", secretValue: VALUE }],
          },
        ],
      }),
    );
  });
  // Outlive the client's pooled connection: Node's 5 s default races it (ECONNRESET).
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  disposers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    logins: () => requests.filter((r) => r.includes("/login")).length,
  };
}

async function load(
  fixture: Awaited<ReturnType<typeof infisical>>,
  {
    dir,
    catalog = async () => [{ id: "acp-test" }],
  }: {
    dir?: string;
    catalog?: () => Promise<Array<{ id: string }>>;
  } = {},
) {
  dir ??= await tempDir();
  const store = new Store(join(dir, "plugins", "infisical"));
  site = fixture.url;
  if (!(await store.load()).length)
    await store.save([{ ...identity, siteUrl: fixture.url }]);
  const host = createFakePluginHost({
    pluginId: "infisical",
    dataDir: dir,
    settings: { siteUrl: fixture.url },
    sdk: {
      providers: { catalog },
      projects: { list: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
  });
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await host.harness.lifecycle.dispose();
  };
  disposers.push(dispose);
  await plugin(host.bb);
  const call = <T>(method: string, input: object = {}) =>
    host.harness.behavior.callRpc(method, input) as Promise<T>;
  return { ...host, dir, store, call, dispose };
}
type List = {
  providers: string[] | null;
  envMap: EnvMapScope[];
  items: Array<{
    lastCheck: Check | null;
    gitMappings: Array<{ match: string; key: string }>;
  }>;
};

test("saved checks record each key's real folder, import source and state", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture);
  const [check] = await call<Check[]>("checks.run");
  expect(check.ok).toBe(true);
  // Folder groups in response order: /apps (with its import), then /apps/gitea.
  // The key whose name contains the Client Secret is never listed.
  expect(check.keys).toEqual([
    {
      name: "shared",
      alias: "SHARED",
      folder: "/apps",
      importedFrom: { environment: "shared-env", path: "/common" },
      state: "loaded",
    },
    { name: "path", alias: "PATH", folder: "/apps", state: "protected" },
    { name: "unlisted", alias: "UNLISTED", folder: "/apps", state: "filtered" },
    {
      name: "gitea-token",
      alias: "GITEA_TOKEN",
      folder: "/apps/gitea",
      state: "loaded",
    },
  ]);
  expect(JSON.stringify(check)).not.toContain(SECRET);
  expect(JSON.stringify(check)).not.toContain(VALUE);
});

test("draft checks never carry keys, with a stored or a fresh secret", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture);
  const stored = await call<Check>("identity.check", {
    draft: { ...identity, clientSecret: "" },
    existingName: "infra",
  });
  expect(stored.ok).toBe(true);
  expect(stored.keys).toBeUndefined();
  expect(JSON.stringify(stored)).not.toContain("gitea-token");
  const fresh = await call<Check>("identity.check", {
    draft: {
      ...identity,
      name: "fresh",
      clientSecret: "another-fixture-secret",
    },
  });
  expect(fresh.ok).toBe(true);
  expect(fresh.keys).toBeUndefined();
});

test("keys survive a restart and the map is built without signing in", async () => {
  const fixture = await infisical();
  const first = await load(fixture);
  await first.call("checks.run");
  await first.dispose();
  const raw = await readFile(join(first.store.dir, "last-checks.json"), "utf8");
  expect(raw).toContain("gitea-token");
  expect(raw).toContain("/common");
  for (const forbidden of [VALUE, SECRET, "fixture-token"])
    expect(raw).not.toContain(forbidden);
  const logins = fixture.logins();
  const second = await load(fixture, { dir: first.dir });
  const list = await second.call<List>("identities.list");
  expect(fixture.logins()).toBe(logins);
  expect(list.items[0].gitMappings).toEqual([
    { match: "git.test/bb", key: "gitea-token" },
  ]);
  const none = list.envMap.find((s) => s.id === "none")!;
  expect(none.unchecked).toEqual([]);
  expect(
    none.rows.map((r) => [r.key, r.state, r.agents, r.git.map((g) => g.match)]),
  ).toEqual([
    ["SHARED", "active", "injected", []],
    ["PATH", "skipped", "off", []],
    ["UNLISTED", "filtered", "off", []],
    ["GITEA_TOKEN", "active", "injected", ["git.test/bb"]],
  ]);
});

test("doctor records keys too, so it doesn't blank the map", async () => {
  const fixture = await infisical();
  const { call, harness } = await load(fixture);
  await harness.behavior.runCli(["doctor"]);
  const list = await call<List>("identities.list");
  expect(list.items[0].lastCheck?.keys?.map((k) => k.alias)).toEqual([
    "SHARED",
    "PATH",
    "UNLISTED",
    "GITEA_TOKEN",
  ]);
});

test("providers are null until bb's catalog answers, then list every contributed id", async () => {
  const fixture = await infisical();
  let answer!: (ids: Array<{ id: string }>) => void;
  const { call } = await load(fixture, {
    catalog: () => new Promise((r) => (answer = r)),
  });
  expect((await call<List>("identities.list")).providers).toBeNull();
  answer([{ id: "acp-test" }, { id: "codex" }]);
  await vi.waitFor(async () =>
    expect((await call<List>("identities.list")).providers).toEqual([
      "claude-code",
      "codex",
      "pi",
      "acp-test",
    ]),
  );
});

test("git destinations are pending until the login-shell capture settles", async () => {
  const { buildEnvMap } = await import("../src/env-map");
  const { describeKeys } = await import("../src/engine");
  const check = {
    ok: true,
    checkedAt: new Date().toISOString(),
    message: "Sign-in and folder access OK",
    folders: [],
    warnings: [],
    keys: describeKeys(identity, [{ name: "gitea-token", folder: "/apps" }]),
  };
  const map = buildEnvMap({
    identities: [identity],
    checks: new Map([[identity.name, check]]),
    projects: [],
    gitBase: null,
  });
  const none = map.find((s) => s.id === "none")!;
  expect(none.rows[0].git).toEqual([
    { match: "git.test/bb", status: "pending" },
  ]);
  expect(none.gitWarnings).toEqual([]);
});

test("identities.list says when the key list is from and whether it has keys", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture);
  expect(
    (await call<{ items: Array<{ keysFrom: unknown }> }>("identities.list"))
      .items[0].keysFrom,
  ).toBeNull();
  await call("checks.run");
  const after = await call<{
    items: Array<{ keysFrom: { ok: boolean; hasKeys: boolean } | null }>;
  }>("identities.list");
  expect(after.items[0].keysFrom).toMatchObject({ ok: true, hasKeys: true });
});

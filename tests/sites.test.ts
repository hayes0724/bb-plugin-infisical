// Each identity carries its own Infisical site URL, so one bb can use several
// Infisical servers. The setting is only the default for new identities.
import { tempDir } from "./temp";
import { isolatedGitEnv } from "./git-env";
import { afterEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import plugin from "../server";
import {
  Client,
  Store,
  doctor,
  identitySchema,
  type Identity,
} from "../src/engine";
import { SITE_SECRET_MESSAGE } from "../src/check-summary";
vi.mock("../src/environment", () => ({
  captureEnv: async () => ({ env: isolatedGitEnv(), captured: true }),
}));

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

/** A fake Infisical that answers with one key named after itself. */
async function infisical(label: string) {
  const requests: string[] = [];
  const s = createServer((req, res) => {
    requests.push(req.url!);
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        req.url?.includes("/login")
          ? { accessToken: `token-${label}`, expiresIn: 300 }
          : {
              secrets: [
                { secretKey: `${label}_KEY`, secretValue: `value-${label}` },
              ],
            },
      ),
    );
  });
  s.keepAliveTimeout = 60_000;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  cleanup.push(async () => {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  });
  return {
    url: `http://127.0.0.1:${(s.address() as { port: number }).port}`,
    requests,
    logins: () => requests.filter((r) => r.includes("/login")).length,
  };
}

const identity = (name: string, siteUrl: string): Identity => ({
  name,
  siteUrl,
  scope: { kind: "global" },
  clientId: `client-${name}`,
  clientSecret: `fixture-client-secret-${name}`,
  clientSecretExpiresAt: null,
  infisicalProjectId: "project",
  environment: "prod",
  secretPaths: ["/"],
  readable: true,
  autoInject: false,
  gitMappings: [],
});

async function load(defaultSite: string, raw: unknown[]) {
  const dir = await tempDir();
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "plugins", "infisical"));
  await mkdir(store.dir, { recursive: true });
  await writeFile(join(store.dir, "identities.json"), JSON.stringify(raw));
  const host = createFakePluginHost({
    pluginId: "infisical",
    dataDir: dir,
    settings: { siteUrl: defaultSite },
    sdk: {
      providers: { catalog: async () => [] },
      projects: { list: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
  });
  cleanup.push(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const call = <T>(method: string, input: object = {}) =>
    host.harness.behavior.callRpc(method, input) as Promise<T>;
  const stored = async () =>
    JSON.parse(
      await readFile(join(store.dir, "identities.json"), "utf8"),
    ) as Identity[];
  return { ...host, store, call, stored };
}

test("site URLs must be http(s) without credentials; trailing slashes drop", () => {
  const base = identity("a", "https://one.test");
  const parse = (siteUrl: string) =>
    identitySchema.safeParse({ ...base, siteUrl });
  expect(parse("https://one.test/").data?.siteUrl).toBe("https://one.test");
  expect(parse("https://one.test/infisical/").data?.siteUrl).toBe(
    "https://one.test/infisical",
  );
  for (const bad of [
    "",
    "one.test",
    "ftp://one.test",
    "https://user:pw@one.test",
    "https://one.test/?x=1",
    "https://one.test/#x",
  ])
    expect(parse(bad).success, bad).toBe(false);
  const { siteUrl, ...missing } = base;
  expect(identitySchema.safeParse(missing).success).toBe(false);
});

test("one client signs each identity in to its own site and reads it there", async () => {
  const one = await infisical("ONE");
  const two = await infisical("TWO");
  const c = new Client();
  expect(await c.secrets(identity("a", one.url))).toEqual({
    ONE_KEY: "value-ONE",
  });
  expect(await c.secrets(identity("b", two.url))).toEqual({
    TWO_KEY: "value-TWO",
  });
  expect(one.logins()).toBe(1);
  expect(two.logins()).toBe(1);
  // Same name, new site: a cached folder of the old site is never reused.
  await expect(c.secrets(identity("a", two.url))).resolves.toEqual({
    TWO_KEY: "value-TWO",
  });
});

test("doctor probes every site in use and names each one", async () => {
  const one = await infisical("ONE");
  const down = "http://127.0.0.1:9";
  const r = await doctor(
    [identity("a", one.url), identity("b", down)],
    new Client(500),
    true,
  );
  expect(r.exitCode).toBe(1);
  expect(r.stdout).toContain(`Infisical  ${one.url}, ${down}`);
  expect(r.checks.filter((c) => c.check === "connection")).toEqual([
    { check: "connection", status: "ok", detail: `${one.url}: Reachable · API v4` },
    {
      check: "connection",
      status: "fail",
      detail: `${down}: Infisical unreachable or API v4 unsupported`,
    },
  ]);
  expect(r.stdout).toContain(`a (All projects · prod · ${one.url})`);
});

test("identities saved before per-identity sites get the setting's site, stored once", async () => {
  const one = await infisical("ONE");
  const two = await infisical("TWO");
  const { siteUrl: _drop, ...legacy } = identity("legacy", one.url);
  const { call, harness, stored } = await load(one.url + "/", [
    legacy,
    identity("other", two.url),
  ]);
  // Migrated and written back, normalized.
  expect((await stored()).map((i) => [i.name, i.siteUrl])).toEqual([
    ["legacy", one.url],
    ["other", two.url],
  ]);
  const list = await call<{ items: Array<{ name: string; siteUrl: string }> }>(
    "identities.list",
  );
  expect(list.items.map((i) => i.siteUrl)).toEqual([one.url, two.url]);
  // Each identity reads from its own server.
  const checks = await call<Array<{ ok: boolean }>>("checks.run");
  expect(checks.map((c) => c.ok)).toEqual([true, true]);
  expect(one.logins()).toBe(1);
  expect(two.logins()).toBe(1);
  // A new default only prefills new identities; saved ones stay put.
  await harness.behavior.setSettings({ siteUrl: "https://elsewhere.test" });
  expect((await stored()).map((i) => i.siteUrl)).toEqual([one.url, two.url]);
  await call("checks.run", { name: "legacy" });
  expect(one.logins()).toBe(1); // token reused, same site
});

test("status probes each site and says which one is down", async () => {
  const one = await infisical("ONE");
  const down = "http://127.0.0.1:9";
  const { call } = await load(one.url, [
    identity("a", one.url),
    identity("b", down),
  ]);
  const status = await call<{
    ok: boolean;
    message: string;
    sites: Array<{ siteUrl: string; ok: boolean }>;
  }>("status.get");
  expect(status.ok).toBe(false);
  expect(status.message).toBe(
    `Can't reach Infisical at ${down}. Check the site URL.`,
  );
  expect(status.sites.map((s) => [s.siteUrl, s.ok])).toEqual([
    [one.url, true],
    [down, false],
  ]);
  // Probes never sign in.
  expect(one.logins()).toBe(0);
});

test("a stored Client Secret is never sent to a different site", async () => {
  const one = await infisical("ONE");
  const other = await infisical("OTHER");
  const { call } = await load(one.url, [identity("a", one.url)]);
  const moved = await call<{ ok: boolean; field?: string; message: string }>(
    "identity.check",
    {
      draft: { ...identity("a", other.url), clientSecret: "" },
      existingName: "a",
    },
  );
  expect(moved).toMatchObject({
    ok: false,
    field: "clientSecret",
    message: SITE_SECRET_MESSAGE,
  });
  expect(other.requests).toEqual([]);
  // Re-entering the secret allows the move.
  const retyped = await call<{ ok: boolean }>("identity.check", {
    draft: { ...identity("a", other.url), clientSecret: "retyped-client-secret" },
    existingName: "a",
  });
  expect(retyped.ok).toBe(true);
  expect(other.logins()).toBe(1);
});

test("the add form is prefilled with the default site", async () => {
  const one = await infisical("ONE");
  const { harness } = await load(one.url, []);
  const pending = harness.behavior.runCli(["identity", "add"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  const form = harness.inspection.pendingInteractions[0];
  expect(
    (form.payload as { defaults: { siteUrl: string } }).defaults.siteUrl,
  ).toBe(one.url);
  harness.behavior.cancelInteraction(form.id);
  await pending;
});

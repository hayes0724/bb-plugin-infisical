// Settings load states: status.get stays cheap, checks are single-flight and
// report per-identity progress, and the last check survives a restart as a
// summary on disk (key names and counts, never values).
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createServer, type IncomingMessage } from "node:http";
import plugin from "../server";
import {
  SignInPauses,
  Store,
  signInPauses,
  signInRefusal,
  type Identity,
} from "../src/engine";
import { tempDir } from "./temp";
import { isolatedGitEnv } from "./git-env";

const capture = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../src/environment", () => ({ captureEnv: () => capture.fn() }));

const KEY_NAME = "fixture_key_name_never_on_disk";
const VALUE = "fixture-secret-value-never-on-disk";
const SECRET = "fixture-client-secret-value";
// The site of the latest load(); each fixture listens on a new port.
let site = "http://unset.invalid";
const identity: Identity = {
  name: "fixture",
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
  secretPaths: ["/"],
  readable: true,
  autoInject: true,
  gitMappings: [],
};
const second: Identity = {
  ...identity,
  name: "second",
  clientId: "client-2",
  get siteUrl() {
    return site;
  },
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

let disposers: Array<() => Promise<void>> = [];
beforeEach(() => {
  capture.fn.mockReset();
  capture.fn.mockImplementation(async () => ({
    env: isolatedGitEnv(),
    captured: true,
  }));
});
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

type Fixture = Awaited<ReturnType<typeof infisical>>;
async function infisical() {
  const requests: string[] = [];
  let gate: Promise<void> | null = null;
  let login: { status: number; message: string } | null = null;
  let secrets: Array<{ secretKey: string; secretValue: string }> = [
    { secretKey: KEY_NAME, secretValue: VALUE },
  ];
  const server = createServer(async (req: IncomingMessage, res) => {
    requests.push(req.url!);
    if (req.url?.includes("/login") && gate) await gate;
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("/login") && login) {
      res.statusCode = login.status;
      res.end(
        JSON.stringify({ statusCode: login.status, message: login.message }),
      );
      return;
    }
    res.end(
      JSON.stringify(
        req.url?.includes("/login")
          ? { accessToken: "fixture-access-token", expiresIn: 300 }
          : req.url?.includes("environment-folder-tree")
            ? { prod: { slug: "prod", name: "Production", folders: [] } }
            : { secrets },
      ),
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
    requests,
    logins: () => requests.filter((r) => r.includes("/login")).length,
    hold() {
      const d = deferred();
      gate = d.promise;
      return () => {
        gate = null;
        d.resolve();
      };
    },
    setSecrets(next: typeof secrets) {
      secrets = next;
    },
    refuseLogin(status: number, message: string) {
      login = { status, message };
    },
    allowLogin() {
      login = null;
    },
  };
}

async function load(
  fixture: Fixture,
  {
    items = [identity],
    dir,
    siteUrl = fixture.url,
    projects = async () => [] as Array<{ id: string; name: string }>,
  }: {
    items?: Identity[];
    dir?: string;
    siteUrl?: string;
    projects?: () => Promise<Array<{ id: string; name: string }>>;
  } = {},
) {
  dir ??= await tempDir();
  const store = new Store(join(dir, "plugins", "infisical"));
  // Identities sign in to `siteUrl`, which is also the default for new ones.
  site = siteUrl;
  await store.save(items.map((i) => ({ ...i, siteUrl })));
  const host = createFakePluginHost({
    pluginId: "infisical",
    dataDir: dir,
    settings: { siteUrl },
    sdk: {
      providers: { catalog: async () => [] },
      projects: { list: projects },
      system: { config: async () => ({ primaryHostId: null }) },
      plugins: { callRpc: async () => ({ ok: true, channels: [] }) },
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
type Status = {
  ok: boolean;
  env: string;
  gitWarnings: { items: string[]; checkedAt: string } | null;
};
type Item = {
  name: string;
  scopeLabel: string;
  checking: boolean;
  lastCheck: {
    ok: boolean;
    code?: string;
    message: string;
    checkedAt: string;
    folders: Array<{ keyCount: number; keyNames?: string[] }>;
  } | null;
};
type List = { items: Item[] };

test("status.get probes without signing in and reports git warnings only from checks", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture);
  const before = await call<Status>("status.get");
  expect(before).toMatchObject({
    ok: true,
    env: "captured",
    gitWarnings: null,
  });
  expect(fixture.logins()).toBe(0);
  await call("checks.run");
  const logins = fixture.logins();
  expect(logins).toBeGreaterThan(0);
  const after = await call<Status>("status.get");
  expect(after.gitWarnings).toEqual({
    items: [],
    checkedAt: expect.any(String),
  });
  expect(fixture.logins()).toBe(logins);
});

test("status.get reports the login-shell capture as pending, then captured or fallback", async () => {
  const fixture = await infisical();
  const shell = deferred<{ env: NodeJS.ProcessEnv; captured: boolean }>();
  capture.fn.mockImplementation(() => shell.promise);
  const { call, harness } = await load(fixture);
  expect((await call<Status>("status.get")).env).toBe("pending");
  const invalidations = harness.inspection.experimental_rpcInvalidations.length;
  shell.resolve({ env: isolatedGitEnv(), captured: false });
  await vi.waitFor(async () =>
    expect((await call<Status>("status.get")).env).toBe("fallback"),
  );
  expect(
    harness.inspection.experimental_rpcInvalidations
      .slice(invalidations)
      .some((tags) => tags?.includes("status")),
  ).toBe(true);
});

test("concurrent checks share one run; rows report checking and refresh one at a time", async () => {
  const fixture = await infisical();
  const { call, harness } = await load(fixture, { items: [identity, second] });
  const release = fixture.hold();
  const all = call<unknown[]>("checks.run");
  const one = call<unknown[]>("checks.run", { name: "second" });
  const again = call<unknown[]>("checks.run");
  await vi.waitFor(() => expect(fixture.logins()).toBe(1));
  const during = await call<List>("identities.list");
  expect(during.items.map((i) => [i.name, i.checking])).toEqual([
    ["fixture", true],
    ["second", true],
  ]);
  const invalidations = harness.inspection.experimental_rpcInvalidations.length;
  release();
  const [a, b, c] = await Promise.all([all, one, again]);
  expect(a).toHaveLength(2);
  expect(b).toHaveLength(1);
  expect(c).toHaveLength(2);
  // One sign-in per identity, not per caller.
  expect(fixture.logins()).toBe(2);
  const identityRefreshes = harness.inspection.experimental_rpcInvalidations
    .slice(invalidations)
    .filter((tags) => tags?.includes("identities"));
  expect(identityRefreshes.length).toBeGreaterThanOrEqual(2);
  const after = await call<List>("identities.list");
  expect(after.items.every((i) => !i.checking && i.lastCheck?.ok)).toBe(true);
});

test("a named check waits for a different run in progress, then runs its own", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture, { items: [identity, second] });
  const release = fixture.hold();
  const first = call<unknown[]>("checks.run", { name: "fixture" });
  await vi.waitFor(() => expect(fixture.logins()).toBe(1));
  const other = call<unknown[]>("checks.run", { name: "second" });
  await new Promise((r) => setTimeout(r, 30));
  expect(fixture.logins()).toBe(1);
  release();
  expect(await first).toHaveLength(1);
  expect(await other).toHaveLength(1);
  expect(fixture.logins()).toBe(2);
});

test("the last check survives a restart as a 0600 summary with key names, never values", async () => {
  const fixture = await infisical();
  // A key whose name contains the Client Secret stays redacted on disk too.
  fixture.setSecrets([
    { secretKey: KEY_NAME, secretValue: VALUE },
    { secretKey: `X_${SECRET}`, secretValue: "fixture-other-value" },
  ]);
  const first = await load(fixture);
  await first.call("checks.run");
  const listed = await first.call<List>("identities.list");
  expect(listed.items[0].lastCheck?.folders[0].keyNames).toEqual([KEY_NAME]);
  await first.dispose();
  const file = join(first.store.dir, "last-checks.json");
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const raw = await readFile(file, "utf8");
  expect(raw).toContain(KEY_NAME);
  for (const forbidden of [
    VALUE,
    "fixture-other-value",
    SECRET,
    "fixture-access-token",
  ])
    expect(raw).not.toContain(forbidden);
  const logins = fixture.logins();
  const reloaded = await load(fixture, { dir: first.dir });
  const item = (await reloaded.call<List>("identities.list")).items[0];
  expect(item.lastCheck).toMatchObject({
    ok: true,
    message: "Sign-in and folder access OK",
    folders: [{ keyCount: 2, keyNames: [KEY_NAME] }],
  });
  expect(fixture.logins()).toBe(logins);
});

test("failure details that name keys are replaced by fixed text on disk", async () => {
  const fixture = await infisical();
  fixture.setSecrets([
    { secretKey: "collide-name", secretValue: VALUE },
    { secretKey: "COLLIDE_NAME", secretValue: VALUE },
  ]);
  const { call, store, dispose } = await load(fixture);
  const [result] =
    await call<Array<{ ok: boolean; message: string }>>("checks.run");
  expect(result.ok).toBe(false);
  expect(result.message).toContain("collide");
  await dispose();
  const raw = await readFile(join(store.dir, "last-checks.json"), "utf8");
  for (const name of ["collide-name", "collide_name"])
    expect(raw.toLowerCase()).not.toContain(name);
  expect(JSON.parse(raw).fixture.message).toBe(
    "Two keys collide after conversion. Rename one key in Infisical.",
  );
});

test("removed identities drop their summary, and an unreadable summary is ignored", async () => {
  const fixture = await infisical();
  const dir = await tempDir();
  const storeDir = join(dir, "plugins", "infisical");
  await mkdir(storeDir, { recursive: true });
  await writeFile(join(storeDir, "last-checks.json"), "{not json");
  const { call, store, dispose } = await load(fixture, {
    dir,
    items: [identity, second],
  });
  expect(
    (await call<List>("identities.list")).items.map((i) => i.lastCheck),
  ).toEqual([null, null]);
  await call("checks.run");
  await store.save([identity]);
  await call("checks.run", { name: "fixture" });
  await dispose();
  // Reload drops entries for identities that no longer exist.
  const reloaded = await load(fixture, { dir, items: [identity] });
  await reloaded.call("checks.run", { name: "fixture" });
  await reloaded.dispose();
  const saved = JSON.parse(
    await readFile(join(store.dir, "last-checks.json"), "utf8"),
  );
  expect(Object.keys(saved)).toEqual(["fixture"]);
});

test("identity.check skips folder discovery when asked; default still discovers", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture);
  const draft = { ...identity, clientSecret: "" };
  const tree = () =>
    fixture.requests.filter((r) => r.includes("environment-folder-tree"))
      .length;
  const saved = await call<{ ok: boolean; discovery?: unknown }>(
    "identity.check",
    { draft, existingName: "fixture", discover: false },
  );
  expect(saved.ok).toBe(true);
  expect(saved.discovery).toBeUndefined();
  expect(tree()).toBe(0);
  const tested = await call<{ ok: boolean; discovery?: unknown[] }>(
    "identity.check",
    { draft, existingName: "fixture" },
  );
  expect(tested.ok).toBe(true);
  expect(tested.discovery).toHaveLength(1);
  expect(tree()).toBe(1);
});

test("an unreachable Infisical is a distinct check failure without a field", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture, { siteUrl: "http://127.0.0.1:9" });
  const [result] =
    await call<
      Array<{ ok: boolean; code?: string; field?: string; message: string }>
    >("checks.run");
  expect(result).toMatchObject({ ok: false, code: "unreachable" });
  expect(result.field).toBeUndefined();
  expect(result.message).toMatch(/didn.t answer|can.t be reached/i);
  const item = (await call<List>("identities.list")).items[0];
  expect(item.lastCheck?.code).toBe("unreachable");
  // Settings rows point at the identity's own site URL.
  expect(result.message).toContain("Check this identity's site URL.");
  const draft = await call<{
    code?: string;
    field?: string;
    message: string;
  }>("identity.check", {
    draft: { ...identity, clientSecret: "" },
    existingName: "fixture",
  });
  expect(draft.code).toBe("unreachable");
  // The form has the field, so it points there.
  expect(draft.message).toContain("Check the site URL.");
  expect(draft.field).toBe("siteUrl");
});

test("identities.list still renders when the projects lookup fails", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture, {
    items: [{ ...identity, scope: { kind: "project", projectId: "p1" } }],
    projects: async () => {
      throw Error("fixture projects failure");
    },
  });
  const list = await call<List>("identities.list");
  expect(list.items.map((i) => i.scopeLabel)).toEqual(["Project"]);
});

test("Infisical's fixed sign-in refusals are told apart", () => {
  expect(signInRefusal(401, "Invalid credentials")).toBe("invalid");
  expect(
    signInRefusal(
      401,
      "This identity auth method is temporarily locked, please try again later",
    ),
  ).toBe("locked");
  expect(signInRefusal(401, "Access denied due to expired client secret")).toBe(
    "expired",
  );
  expect(
    signInRefusal(
      401,
      "Access denied due to client secret usage limit reached",
    ),
  ).toBe("usage_limit");
  expect(
    signInRefusal(429, "Failed to acquire lock: rate limit exceeded"),
  ).toBe("busy");
  expect(signInRefusal(401, undefined)).toBeNull();
  expect(signInRefusal(500, "Invalid credentials")).toBeNull();
});

test("a locked identity pauses every secret; a rejection pauses that secret and briefly the Client ID", async () => {
  const fixture = await infisical();
  const { call } = await load(fixture, { items: [identity, second] });
  fixture.refuseLogin(
    401,
    "This identity auth method is temporarily locked, please try again later",
  );
  const [locked] = await call<Array<{ code?: string; message: string }>>(
    "checks.run",
    { name: "fixture" },
  );
  expect(locked.code).toBe("locked");
  expect(locked.message).toMatch(/temporarily locked/);
  const logins = fixture.logins();
  // Even a freshly typed secret for the same client ID waits out the lock.
  const fresh = await call<{ code?: string }>("identity.check", {
    draft: { ...identity, clientSecret: "fresh-fixture-client-secret" },
    existingName: "fixture",
  });
  // Reported as the lock itself, with its time left.
  expect(fresh.code).toBe("locked");
  expect(fixture.logins()).toBe(logins);

  fixture.refuseLogin(401, "Invalid credentials");
  const [rejected] = await call<Array<{ code?: string }>>("checks.run", {
    name: "second",
  });
  expect(rejected.code).toBe("rejected");
  const afterReject = fixture.logins();
  // Same secret again: paused without a sign-in.
  const [again] = await call<Array<{ code?: string }>>("checks.run", {
    name: "second",
  });
  expect(again.code).toBe("paused");
  expect(fixture.logins()).toBe(afterReject);
  // A different secret waits out the 35 s Client ID window (it can no longer
  // try immediately: three quick wrong secrets would lock the identity).
  const other = await call<{ code?: string }>("identity.check", {
    draft: { ...second, clientSecret: "another-fixture-client-secret" },
    existingName: "second",
  });
  expect(other.code).toBe("paused");
  expect(fixture.logins()).toBe(afterReject);
});

test("Settings reads never sign in, even after refusals", async () => {
  const fixture = await infisical();
  fixture.refuseLogin(401, "Invalid credentials");
  const { call } = await load(fixture);
  await call("checks.run");
  const logins = fixture.logins();
  for (let n = 0; n < 3; n++) {
    await call("status.get");
    await call("identities.list");
    await call("activity.list");
  }
  expect(fixture.logins()).toBe(logins);
});

// --- Lockout protection on every sign-in path (reviewer findings 1-4, 6) ---
const INVALID = "Invalid credentials";
const LOCKED =
  "This identity auth method is temporarily locked, please try again later";
const threadCtx = { threadId: "t", projectId: "p", hostId: "remote" };

test("different wrong secrets in a row sign in at most once per 35 s", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const fixture = await infisical();
    fixture.refuseLogin(401, INVALID);
    const { call } = await load(fixture);
    const attempt = (n: number) =>
      call<{ code?: string; message: string }>("identity.check", {
        draft: { ...identity, clientSecret: `wrong-fixture-secret-${n}` },
        existingName: "fixture",
      });
    expect((await attempt(1)).code).toBe("rejected");
    const second = await attempt(2);
    const third = await attempt(3);
    expect([second.code, third.code]).toEqual(["paused", "paused"]);
    expect(second.message).toMatch(/\b3\d s\b/);
    expect(fixture.logins()).toBe(1);
    vi.setSystemTime(Date.now() + 36_000);
    expect((await attempt(4)).code).toBe("rejected");
    expect(fixture.logins()).toBe(2);
    // The refused secret itself stays paused for 5 minutes.
    expect((await attempt(1)).code).toBe("paused");
    expect(fixture.logins()).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("after a refusal, auto-inject skips the identity quietly without signing in", async () => {
  const fixture = await infisical();
  fixture.refuseLogin(401, INVALID);
  const { call, harness } = await load(fixture);
  await call("checks.run");
  const logins = fixture.logins();
  for (let n = 0; n < 3; n++)
    expect(
      await harness.behavior.resolveProviderEnv("codex", threadCtx),
    ).toEqual([]);
  expect(fixture.logins()).toBe(logins);
  expect(
    harness.inspection.logEntries.filter((e) =>
      /auto-inject unavailable/.test(e.message),
    ),
  ).toEqual([]);
  expect(harness.inspection.sdk.callsTo("plugins.callRpc")).toEqual([]);
});

test("after a refusal, list, get, run and doctor report the pause without signing in", async () => {
  const fixture = await infisical();
  fixture.refuseLogin(401, LOCKED);
  const { call, harness } = await load(fixture);
  await call("checks.run");
  const logins = fixture.logins();
  for (const argv of [
    ["list"],
    ["get", KEY_NAME],
    ["run", "--", process.execPath, "-e", "process.exit(0)"],
  ]) {
    const result = await harness.behavior.runCli(argv, { projectId: "p" });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/locked/i);
    expect(result.stdout + result.stderr).not.toContain(SECRET);
  }
  const doctor = await harness.behavior.runCli(["doctor"]);
  expect(doctor.stdout).toMatch(/locked/i);
  expect(fixture.logins()).toBe(logins);
});

test("checking a locked identity again keeps Locked with the time left, never 'save a new secret'", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const fixture = await infisical();
    fixture.refuseLogin(401, LOCKED);
    const { call } = await load(fixture);
    await call("checks.run");
    vi.setSystemTime(Date.now() + 60_000);
    const [again] =
      await call<Array<{ code?: string; message: string }>>("checks.run");
    expect(again.code).toBe("locked");
    expect(again.message).toMatch(/4 min/);
    expect(again.message).not.toMatch(/Save a new Client Secret/);
    const item = (await call<List>("identities.list")).items[0];
    expect(item.lastCheck?.code).toBe("locked");
  } finally {
    vi.useRealTimers();
  }
});

test("429 replies get their own copy: lock contention pauses 60 s, a rate limit says so", async () => {
  const fixture = await infisical();
  fixture.refuseLogin(429, "Failed to acquire lock: rate limit exceeded");
  const { call } = await load(fixture);
  const [busy] = await call<Array<{ code?: string }>>("checks.run");
  expect(busy.code).toBe("busy");
  const [paused] =
    await call<Array<{ code?: string; message: string }>>("checks.run");
  expect(paused.message).toMatch(/\b(5\d|60) s\b|1 min/);
  const limited = await infisical();
  limited.refuseLogin(429, "Too many requests");
  const other = await load(limited);
  const [rate] =
    await other.call<Array<{ code?: string; message: string }>>("checks.run");
  expect(rate.code).toBe("busy");
  expect(rate.message).toMatch(/rate-limit/i);
  expect(rate.message).not.toMatch(/site URL/);
});

test("a disposed instance stops its check run and stops writing the summary", async () => {
  const fixture = await infisical();
  const { call, store, dispose } = await load(fixture, {
    items: [identity, second],
  });
  const release = fixture.hold();
  const run = call("checks.run").catch(() => null);
  await vi.waitFor(() => expect(fixture.logins()).toBe(1));
  await dispose();
  release();
  await run;
  await new Promise((r) => setTimeout(r, 50));
  expect(fixture.logins()).toBe(1);
  await expect(
    readFile(join(store.dir, "last-checks.json"), "utf8"),
  ).rejects.toThrow();
});

// --- Reviewer round 2 (review-b1fix.md) ---
test("sign-ins that start together for one Client ID reach Infisical once", async () => {
  const fixture = await infisical();
  fixture.refuseLogin(401, INVALID);
  // Two identities share a Client ID (same Infisical identity, other folders).
  const twin: Identity = { ...identity, name: "twin", secretPaths: ["/other"] };
  const { call, harness } = await load(fixture, { items: [identity, twin] });
  const release = fixture.hold();
  const draft = (n: number) =>
    call("identity.check", {
      draft: { ...identity, clientSecret: `wrong-fixture-secret-${n}` },
      existingName: "fixture",
    });
  const pending = [
    draft(1),
    draft(2),
    draft(3),
    harness.behavior.resolveProviderEnv("codex", threadCtx),
  ];
  await vi.waitFor(() => expect(fixture.logins()).toBe(1));
  await new Promise((r) => setTimeout(r, 30));
  expect(fixture.logins()).toBe(1);
  release();
  await Promise.all(pending);
  expect(fixture.logins()).toBe(1);
});

test("a saved check reuses a valid token during a Client ID pause; paused results don't replace the stored one", async () => {
  const fixture = await infisical();
  const { call, store, dispose } = await load(fixture);
  const [first] = await call<Array<{ ok: boolean }>>("checks.run");
  expect(first.ok).toBe(true);
  // A typo in the form pauses the Client ID for 35 s...
  fixture.refuseLogin(401, INVALID);
  const typo = await call<{ code?: string }>("identity.check", {
    draft: { ...identity, clientSecret: "typo-fixture-client-secret" },
    existingName: "fixture",
  });
  expect(typo.code).toBe("rejected");
  // ...but the saved identity still holds a valid token, so its check works.
  const logins = fixture.logins();
  const [again] = await call<Array<{ ok: boolean }>>("checks.run");
  expect(again.ok).toBe(true);
  expect(fixture.logins()).toBe(logins);
  await dispose();
  const saved = JSON.parse(
    await readFile(join(store.dir, "last-checks.json"), "utf8"),
  );
  expect(saved.fixture.ok).toBe(true);
});

test("a paused result is shown but the last real result stays on disk", async () => {
  const fixture = await infisical();
  const first = await load(fixture);
  await first.call("checks.run");
  // A typo in the form pauses the Client ID for 35 s.
  fixture.refuseLogin(401, INVALID);
  await first.call("identity.check", {
    draft: { ...identity, clientSecret: "typo-fixture-client-secret" },
    existingName: "fixture",
  });
  await first.dispose();
  // After a reload no token is held, so the check is paused...
  const reloaded = await load(fixture, { dir: first.dir });
  const [paused] = await reloaded.call<Array<{ code?: string }>>("checks.run");
  expect(paused.code).toBe("paused");
  expect(
    (await reloaded.call<List>("identities.list")).items[0].lastCheck?.code,
  ).toBe("paused");
  await reloaded.dispose();
  // ...but the stored summary keeps the last real result.
  const saved = JSON.parse(
    await readFile(join(first.store.dir, "last-checks.json"), "utf8"),
  );
  expect(saved.fixture.ok).toBe(true);
});

test("a pause survives dispose and reload of the plugin", async () => {
  const fixture = await infisical();
  fixture.refuseLogin(401, INVALID);
  const first = await load(fixture);
  await first.call("checks.run");
  await first.dispose();
  const logins = fixture.logins();
  const reloaded = await load(fixture, { dir: first.dir });
  const [result] = await reloaded.call<Array<{ code?: string }>>("checks.run");
  expect(result.code).toBe("paused");
  expect(fixture.logins()).toBe(logins);
});

test("pause book: one per site regardless of a trailing slash; expired entries are dropped", () => {
  expect(signInPauses("https://x.test/")).toBe(signInPauses("https://x.test"));
  const book = new SignInPauses();
  const who = { clientId: "c", clientSecret: "s".repeat(20) };
  book.record(who, 401, "invalid", 0);
  expect(book.get(who, 1000)?.reason).toBe("rejected");
  expect(book.get(who, 10 * 60_000)).toBeUndefined();
  expect(book.size).toBe(0);
});

// --- Final review (review-final.md finding 1) ---
test("doctor during a pause never replaces the last real check", async () => {
  const fixture = await infisical();
  const first = await load(fixture);
  await first.call("checks.run");
  fixture.refuseLogin(401, INVALID);
  // A form typo pauses the Client ID for 35 s.
  await first.call("identity.check", {
    draft: { ...identity, clientSecret: "typo-fixture-client-secret" },
    existingName: "fixture",
  });
  await first.dispose();
  // After a reload no token is held, so doctor hits the pause.
  const reloaded = await load(fixture, { dir: first.dir });
  const logins = fixture.logins();
  const doctor = await reloaded.harness.behavior.runCli(["doctor"]);
  expect(doctor.stdout).toMatch(/paused/);
  expect(fixture.logins()).toBe(logins);
  const list = await reloaded.call<
    List & {
      envMap: Array<{ id: string; unchecked: string[]; rows: unknown[] }>;
    }
  >("identities.list");
  expect(list.items[0].lastCheck?.code).toBe("paused");
  const none = list.envMap.find((s) => s.id === "none")!;
  expect(none.unchecked).toEqual([]);
  expect(none.rows).toHaveLength(1);
  await reloaded.dispose();
  const saved = JSON.parse(
    await readFile(join(first.store.dir, "last-checks.json"), "utf8"),
  );
  expect(saved.fixture.ok).toBe(true);
});

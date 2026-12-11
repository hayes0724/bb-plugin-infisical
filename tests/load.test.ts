// Plugin load must not wait on anything bb only answers after every plugin has
// loaded. During server boot bb loads plugins one at a time and answers
// `sdk.providers.catalog()` only once registrations settle, i.e. after the whole
// load pass, so awaiting it in the factory deadlocks until bb's 30s load timeout.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { join } from "node:path";
import { createServer } from "node:http";
import plugin from "../server";
import { Store } from "../src/engine";
import { tempDir } from "./temp";
import { isolatedGitEnv } from "./git-env";

const capture = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../src/environment", () => ({ captureEnv: () => capture.fn() }));

const identity = {
  name: "fixture",
  siteUrl: "https://placeholder.invalid",
  scope: { kind: "global" as const },
  clientId: "client",
  clientSecret: "fixture-client-secret",
  clientSecretExpiresAt: "2030-01-01",
  infisicalProjectId: "if-project",
  environment: "prod",
  secretPaths: ["/"],
  readable: true,
  autoInject: false,
  gitMappings: [{ match: "git.test/Team", key: "KEY", username: "agent" }],
};
const ctx = { threadId: "t", projectId: "p", hostId: "remote" };
const FIXED = ["claude-code", "codex", "pi"];
// Generous for a loaded CI box; the deadlock it guards against is 30s.
const LOAD_BOUND_MS = 2000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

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

async function load(
  catalog: () => Promise<Array<{ id: string }>>,
  {
    items = [identity],
    refuse = [],
  }: { items?: Array<typeof identity>; refuse?: string[] } = {},
) {
  const dir = await tempDir();
  // Minimal Infisical: nothing at load contacts it; run and doctor do.
  const infisical = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        req.url?.includes("/login")
          ? { accessToken: "fixture-access-token", expiresIn: 300 }
          : { secrets: [{ secretKey: "KEY", secretValue: "fixture-value" }] },
      ),
    );
  });
  // Outlive the client's pooled connection: Node's 5 s default races it (ECONNRESET).
  infisical.keepAliveTimeout = 60_000;
  await new Promise<void>((r) => infisical.listen(0, "127.0.0.1", r));
  disposers.push(async () => {
    infisical.closeAllConnections();
    await new Promise<void>((r) => infisical.close(() => r()));
  });
  const siteUrl = `http://127.0.0.1:${(infisical.address() as { port: number }).port}`;
  await new Store(join(dir, "plugins", "infisical")).save(
    items.map((i) => ({ ...i, siteUrl })),
  );
  const host = createFakePluginHost({
    pluginId: "infisical",
    dataDir: dir,
    settings: { siteUrl },
    sdk: {
      providers: { catalog },
      projects: { list: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
  });
  const register = host.bb.providers.experimental_contributeEnv.bind(
    host.bb.providers,
  );
  const contributeEnv = vi
    .spyOn(host.bb.providers, "experimental_contributeEnv")
    .mockImplementation((id, resolve) => {
      // Models bb refusing one id, e.g. a discarded plugin handle.
      if (refuse.includes(id)) throw Error("fixture registration refused");
      register(id, resolve);
    });
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await host.harness.lifecycle.dispose();
  };
  disposers.push(dispose);
  const started = performance.now();
  const outcome = await Promise.race([
    Promise.resolve(plugin(host.bb)).then(() => "loaded"),
    new Promise((r) => setTimeout(() => r("timed out"), LOAD_BOUND_MS)),
  ]);
  const elapsed = performance.now() - started;
  const contributed = () => contributeEnv.mock.calls.map(([id]) => id);
  return { ...host, outcome, elapsed, contributed, dispose };
}

test("setup finishes during server boot while the provider catalog never answers", async () => {
  const { harness, outcome, elapsed, contributed } = await load(
    () => new Promise(() => {}),
  );
  expect(outcome).toBe("loaded");
  expect(elapsed).toBeLessThan(LOAD_BOUND_MS);
  expect(contributed()).toEqual(FIXED);
  for (const provider of FIXED) {
    const entries = await harness.behavior.resolveProviderEnv(provider, ctx);
    expect(entries.map((e) => e.name)).toContain("GIT_CONFIG_COUNT");
  }
  expect(await harness.behavior.resolveProviderEnv("acp-test", ctx)).toEqual(
    [],
  );
});

test("catalog ids get contributors once the catalog answers after setup returned", async () => {
  const catalog = deferred<Array<{ id: string }>>();
  const { harness, outcome, contributed } = await load(() => catalog.promise);
  expect(outcome).toBe("loaded");
  expect(await harness.behavior.resolveProviderEnv("acp-test", ctx)).toEqual(
    [],
  );
  // The catalog repeats fixed ids; re-registering one would be rejected by bb.
  catalog.resolve([{ id: "codex" }, { id: "acp-test" }, { id: "pi" }]);
  await vi.waitFor(() => expect(contributed()).toContain("acp-test"));
  expect(contributed()).toEqual([...FIXED, "acp-test"]);
  const late = await harness.behavior.resolveProviderEnv("acp-test", ctx);
  expect(late.map((e) => e.name)).toContain("GIT_CONFIG_COUNT");
  expect(late).toEqual(await harness.behavior.resolveProviderEnv("codex", ctx));
  expect(
    harness.inspection.logEntries.filter((e) => e.level !== "debug"),
  ).toEqual([]);
});

test("a rejected catalog logs one warning and leaves fixed contributors working", async () => {
  const { harness, outcome, contributed } = await load(async () => {
    throw Error("fixture catalog failure");
  });
  expect(outcome).toBe("loaded");
  await vi.waitFor(() =>
    expect(
      harness.inspection.logEntries.filter((e) => e.level === "warn"),
    ).toHaveLength(1),
  );
  expect(harness.inspection.logEntries[0].message).toMatch(/provider catalog/);
  expect(contributed()).toEqual(FIXED);
  const entries = await harness.behavior.resolveProviderEnv("codex", ctx);
  expect(entries.map((e) => e.name)).toContain("GIT_CONFIG_COUNT");
});

test("a catalog answering after dispose registers nothing and raises nothing", async () => {
  const catalog = deferred<Array<{ id: string }>>();
  const { harness, contributed, dispose } = await load(() => catalog.promise);
  await dispose();
  catalog.resolve([{ id: "acp-test" }]);
  await flush();
  await flush();
  expect(contributed()).toEqual(FIXED);
  expect(
    harness.inspection.logEntries.filter((e) => e.level === "warn"),
  ).toEqual([]);
  // Rejection after dispose is equally silent.
  const rejected = deferred<Array<{ id: string }>>();
  const second = await load(() => rejected.promise);
  await second.dispose();
  rejected.reject(Error("fixture late failure"));
  await flush();
  expect(
    second.harness.inspection.logEntries.filter((e) => e.level === "warn"),
  ).toEqual([]);
});

test("setup does not wait for the login-shell capture; concurrent consumers share one", async () => {
  const shell = deferred<{ env: NodeJS.ProcessEnv; captured: boolean }>();
  capture.fn.mockImplementation(() => shell.promise);
  const { harness, outcome } = await load(async () => []);
  expect(outcome).toBe("loaded");
  expect(capture.fn).toHaveBeenCalledTimes(1);
  const settled: string[] = [];
  const track = <T>(name: string, p: Promise<T>) =>
    p.then((value) => {
      settled.push(name);
      return value;
    });
  const env = track("env", harness.behavior.resolveProviderEnv("codex", ctx));
  // status.get never waits: it reports the capture as pending.
  const status = () =>
    harness.behavior.callRpc("status.get", {}) as Promise<{ env: string }>;
  expect((await status()).env).toBe("pending");
  const doctor = track("doctor", harness.behavior.runCli(["doctor"]));
  const run = track(
    "run",
    harness.behavior.runCli(
      ["run", "--", process.execPath, "-e", "process.exit(0)"],
      // No thread: run on the bb server host without thread environment lookups.
      { projectId: "p" },
    ),
  );
  await flush();
  await flush();
  expect(settled).toEqual([]);
  shell.resolve({ env: isolatedGitEnv(), captured: true });
  const [entries, doctorResult, runResult] = await Promise.all([
    env,
    doctor,
    run,
  ]);
  expect(capture.fn).toHaveBeenCalledTimes(1);
  expect(entries.map((e) => e.name)).toContain("GIT_CONFIG_COUNT");
  expect((await status()).env).toBe("captured");
  expect(doctorResult.stdout).toContain("login-shell environment captured");
  expect(runResult.exitCode).toBe(0);
  // --refresh-env starts exactly one new capture that later consumers share.
  capture.fn.mockImplementation(async () => ({
    env: isolatedGitEnv(),
    captured: false,
  }));
  const refreshed = await harness.behavior.runCli(["doctor", "--refresh-env"]);
  expect(capture.fn).toHaveBeenCalledTimes(2);
  expect(refreshed.stdout).toContain("fallback to host environment");
  expect((await status()).env).toBe("fallback");
  expect(capture.fn).toHaveBeenCalledTimes(2);
});

test("a capture fallback surfaces in doctor and status exactly as before", async () => {
  capture.fn.mockImplementation(async () => ({
    env: isolatedGitEnv(),
    captured: false,
  }));
  const { harness } = await load(async () => []);
  const doctor = await harness.behavior.runCli(["doctor"]);
  expect(doctor.stdout).toContain(
    "! login-shell environment fallback to host environment",
  );
  const json = JSON.parse(
    (await harness.behavior.runCli(["doctor", "--json"])).stdout,
  ) as { checks: Array<{ status: string; detail: string }> };
  expect(json.checks).toContainEqual(
    expect.objectContaining({
      status: "warn",
      detail: expect.stringMatching(/login-shell|host environment/i),
    }),
  );
  expect(
    ((await harness.behavior.callRpc("status.get", {})) as { env: string }).env,
  ).toBe("fallback");
});

test("one refused catalog id is reported and does not stop the others", async () => {
  const catalog = deferred<Array<{ id: string }>>();
  const { harness, contributed } = await load(() => catalog.promise, {
    refuse: ["acp-broken"],
  });
  catalog.resolve([{ id: "acp-broken" }, { id: "acp-test" }]);
  await vi.waitFor(() => expect(contributed()).toContain("acp-test"));
  expect(contributed()).toEqual([...FIXED, "acp-broken", "acp-test"]);
  const warnings = harness.inspection.logEntries
    .filter((e) => e.level === "warn")
    .map((e) => e.message);
  expect(warnings).toEqual([
    "Infisical auto-inject registration failed for provider acp-broken",
  ]);
  const late = await harness.behavior.resolveProviderEnv("acp-test", ctx);
  expect(late.map((e) => e.name)).toContain("GIT_CONFIG_COUNT");
  expect(await harness.behavior.resolveProviderEnv("acp-broken", ctx)).toEqual(
    [],
  );
});

test("a refused fixed id does not fail setup or block the other providers", async () => {
  const { harness, outcome } = await load(async () => [{ id: "codex" }], {
    refuse: ["codex"],
  });
  expect(outcome).toBe("loaded");
  await flush();
  // Not marked contributed after refusal, so the catalog's codex retries it.
  expect(
    harness.inspection.logEntries.filter((e) => e.level === "warn"),
  ).toHaveLength(2);
  const entries = await harness.behavior.resolveProviderEnv("pi", ctx);
  expect(entries.map((e) => e.name)).toContain("GIT_CONFIG_COUNT");
});

test("auto-injected secrets do not wait for a hanging login-shell capture", async () => {
  capture.fn.mockImplementation(() => new Promise(() => {}));
  const secretsOnly = { ...identity, autoInject: true, gitMappings: [] };
  const { harness, outcome } = await load(async () => [], {
    items: [secretsOnly],
  });
  expect(outcome).toBe("loaded");
  const entries = await Promise.race([
    harness.behavior.resolveProviderEnv("codex", ctx),
    new Promise<"hung">((r) => setTimeout(() => r("hung"), LOAD_BOUND_MS)),
  ]);
  expect(entries).not.toBe("hung");
  expect(entries).toEqual([
    expect.objectContaining({ name: "KEY", value: "fixture-value" }),
  ]);
});

test("git mappings still wait for the capture; no host-env fallback on a deadline", async () => {
  const shell = deferred<{ env: NodeJS.ProcessEnv; captured: boolean }>();
  capture.fn.mockImplementation(() => shell.promise);
  const { harness } = await load(async () => []);
  let settled = false;
  const pending = harness.behavior
    .resolveProviderEnv("codex", ctx)
    .then((entries) => {
      settled = true;
      return entries;
    });
  await new Promise((r) => setTimeout(r, 50));
  expect(settled).toBe(false);
  // A captured GIT_CONFIG_COUNT shifts Infisical's entries after it.
  shell.resolve({
    env: {
      ...isolatedGitEnv(),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.pager",
      GIT_CONFIG_VALUE_0: "cat",
    },
    captured: true,
  });
  const entries = await pending;
  // One captured pair plus Infisical's two (helper reset and helper).
  expect(entries.find((e) => e.name === "GIT_CONFIG_COUNT")?.value).toBe("3");
  expect(entries.find((e) => e.name === "GIT_CONFIG_KEY_0")?.value).toBe(
    "core.pager",
  );
});

import { tempDir } from "./temp";
import { isolatedGitEnv } from "./git-env";
import { afterEach, expect, test, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { rm, readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import plugin from "../server";
import { Store, type Identity } from "../src/engine";
vi.mock("../src/environment", () => ({
  captureEnv: async () => ({ env: isolatedGitEnv(), captured: true }),
}));
const value = "fixture-value-never-in-metadata",
  clientSecret = "fixture-client-secret";
// The fake Infisical of the latest setup(); each one listens on a new port.
let site = "http://unset.invalid";
const identity = {
  name: "fixture",
  /** A getter, so `{ ...identity }` form submissions target the live fake. */
  get siteUrl() {
    return site;
  },
  scope: { kind: "global" as const },
  clientId: "client",
  clientSecret,
  clientSecretExpiresAt: "2030-01-01",
  infisicalProjectId: "if-project",
  environment: "prod",
  secretPaths: ["/"],
  readable: true,
  autoInject: true,
  gitMappings: [],
};
let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});
async function setup(
  items: Identity[] = [identity],
  loginStatus = 200,
  secrets = [{ secretKey: "KEY", secretValue: value }],
  rawStorage = false,
  folders?: Record<
    string,
    {
      status?: number;
      secrets: Array<{
        secretKey: string;
        secretValue: string;
        secretPath?: string;
      }>;
    }
  >,
) {
  const dir = await tempDir();
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const requests: string[] = [];
  const s = createServer((req, res) => {
    requests.push(req.url!);
    const path = new URL(req.url!, "http://fixture").searchParams.get(
      "secretPath",
    );
    const folder = path ? folders?.[path] : undefined;
    if (folder?.status) res.statusCode = folder.status;
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("/login")) res.statusCode = loginStatus;
    res.end(
      JSON.stringify(
        req.url?.includes("/login")
          ? { accessToken: "fixture-access-token", expiresIn: 300 }
          : { secrets: folder?.secrets ?? secrets },
      ),
    );
  });
  // Outlive the client's pooled connection: Node's 5 s default races it (ECONNRESET).
  s.keepAliveTimeout = 60_000;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  cleanup.push(async () => {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  });
  const url = `http://127.0.0.1:${(s.address() as any).port}`;
  site = url;
  // Items spread before this call captured the previous site.
  items = items.map((i) => ({ ...i, siteUrl: url }));
  const store = new Store(join(dir, "plugins", "infisical"));
  if (rawStorage) {
    await mkdir(store.dir, { recursive: true });
    await writeFile(join(store.dir, "identities.json"), JSON.stringify(items));
  } else {
    await store.save(items);
  }
  const host = createFakePluginHost({
    pluginId: "infisical",
    dataDir: dir,
    settings: { siteUrl: url },
    experimental_callHostRpc: async ({ method, input }) => ({
      prefixes:
        method === "installGitHelper" &&
        input &&
        typeof input === "object" &&
        "prefixes" in input
          ? input.prefixes
          : [],
      warnings:
        method === "gitHelperStatus"
          ? [
              "Mapped prefix git.test/owner has no complete Infisical git helper configured",
            ]
          : [],
    }),
    sdk: {
      providers: { catalog: async () => [{ id: "acp-test" }] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  // Catalog providers (acp-test) are registered after setup returns; see load.test.ts.
  await new Promise((r) => setTimeout(r, 0));
  return { ...host, dir, store, requests };
}
async function cancelReopened(
  harness: Awaited<ReturnType<typeof setup>>["harness"],
) {
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions[0]?.payload).toHaveProperty(
      "error",
      expect.stringMatching(/.+/),
    ),
  );
  const form = harness.inspection.pendingInteractions[0];
  const payload = form.payload;
  expect(JSON.stringify(payload)).not.toContain(clientSecret);
  harness.behavior.cancelInteraction(form.id);
  return payload as { error: string };
}
test("CLI help, list, JSON errors, form descriptions and audit never expose secrets", async () => {
  const { harness, store } = await setup();
  const output = [];
  output.push(await harness.behavior.runCli(["--help"]));
  output.push(
    await harness.behavior.runCli(["list", "--json"], {
      projectId: "p",
      threadId: "t",
    }),
  );
  output.push(
    await harness.behavior.runCli(["get", "MISSING", "--json"], {
      threadId: "t",
    }),
  );
  output.push(await harness.behavior.runCli(["identity", "list", "--json"]));
  output.push(await harness.behavior.runCli(["identity", "add"]));
  const pending = harness.behavior.runCli(["identity", "add"], {
    threadId: "t",
    projectId: "p",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions.length).toBe(1),
  );
  const form = harness.inspection.pendingInteractions[0];
  output.push(
    form.payload,
    await form.describeSubmission!({ ...identity, name: "new" }),
  );
  harness.behavior.submitInteraction(form.id, { ...identity, name: "new" });
  output.push(await pending);
  expect(await store.load()).toHaveLength(2);
  output.push(
    await harness.behavior
      .runCli(["get", "KEY", "--identity", "fixture"], { threadId: "t" })
      .then((r) => ({ exitCode: r.exitCode })),
  );
  output.push(
    await readFile(join(store.dir, "run-log.jsonl"), "utf8"),
    harness.inspection.logEntries,
  );
  for (const secret of [value, clientSecret, "fixture-access-token"])
    expect(JSON.stringify(output)).not.toContain(secret);
});
test("remove and update require submitted form; cancellation changes nothing", async () => {
  const { harness, store } = await setup();
  const cmd = harness.behavior.runCli(["identity", "remove", "fixture"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions.length).toBe(1),
  );
  const f = harness.inspection.pendingInteractions[0];
  expect(JSON.stringify(f.payload)).not.toContain(clientSecret);
  harness.behavior.cancelInteraction(f.id);
  await cmd;
  expect(await store.load()).toHaveLength(1);
});
test("all provider resolvers register and null thread contributes nothing", async () => {
  const { harness } = await setup();
  for (const id of ["claude-code", "codex", "pi"])
    expect(
      await harness.behavior.resolveProviderEnv(id, {
        threadId: null,
        projectId: null,
        hostId: "remote",
      }),
    ).toEqual([]);
  expect(
    await harness.behavior.resolveProviderEnv("codex", {
      threadId: "t",
      projectId: "p",
      hostId: "remote",
    }),
  ).toEqual([{ name: "KEY", value, reason: "Infisical opt-in identity" }]);
});
test("remote run refuses before loading secrets; text get/list still work", async () => {
  const { harness } = await setup();
  harness.inspection.sdk.stub("system.config", async () => ({
    primaryHostId: "server",
  }));
  harness.inspection.sdk.stub("threads.get", async () => ({
    environmentId: "env",
  }));
  harness.inspection.sdk.stub("environments.get", async () => ({
    hostId: "remote",
    path: "/remote/path",
  }));
  const ctx = { threadId: "t", projectId: "p" };
  const r = await harness.behavior.runCli(
    ["run", "--", process.execPath, "-e", "process.exit()"],
    ctx,
  );
  expect(r.exitCode).toBe(1);
  expect(r.stderr).toContain("run only works for threads on server");
  expect((await harness.behavior.runCli(["get", "KEY"], ctx)).stdout).toBe(
    value + "\n",
  );
  expect((await harness.behavior.runCli(["list"], ctx)).exitCode).toBe(0);
});
test("legacy git cleanup dispatches to the thread host; installation is retired", async () => {
  const { harness } = await setup();
  harness.inspection.sdk.stub("system.config", async () => ({
    primaryHostId: "server",
  }));
  harness.inspection.sdk.stub("threads.get", async () => ({
    environmentId: "env",
  }));
  harness.inspection.sdk.stub("environments.get", async () => ({
    hostId: "remote",
  }));
  const removed = await harness.behavior.runCli(
    ["doctor", "--uninstall-git-helper"],
    { threadId: "t" },
  );
  expect(removed.exitCode).toBe(0);
  expect(removed.stdout).toContain("entries removed");
  expect(harness.inspection.experimental_hostRpcCalls[0]).toMatchObject({
    hostId: "remote",
    method: "uninstallGitHelper",
    input: { prefixes: [] },
  });
  expect(
    (await harness.behavior.runCli(["doctor", "--install-git-helper"]))
      .exitCode,
  ).not.toBe(0);
});
test("invalid submitted autoInject and failed auth save nothing", async () => {
  const { harness, store } = await setup();
  const p = harness.behavior.runCli(["identity", "add"], { threadId: "t" });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions.length).toBe(1),
  );
  harness.behavior.submitInteraction(
    harness.inspection.pendingInteractions[0].id,
    { ...identity, name: "bad", readable: false },
  );
  await cancelReopened(harness);
  expect((await p).stdout).toBe("Cancelled\n");
  expect(await store.load()).toHaveLength(1);
});

test("run masks secrets and client credentials, audit excludes credential argv0", async () => {
  const { harness, store } = await setup();
  harness.inspection.sdk.stub("system.config", async () => ({
    primaryHostId: "server",
  }));
  const result = await harness.behavior.runCli([
    "run",
    "--",
    process.execPath,
    "-e",
    `console.log(${JSON.stringify(value)}, ${JSON.stringify(clientSecret)})`,
  ]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("[infisical:KEY]");
  const bad = await harness.behavior.runCli(["run", "--", clientSecret]);
  const output = JSON.stringify([
    result,
    bad,
    await readFile(join(store.dir, "run-log.jsonl"), "utf8"),
    harness.inspection.logEntries,
  ]);
  for (const secret of [value, clientSecret, "fixture-access-token"])
    expect(output).not.toContain(secret);
});

test("failed form validation saves nothing and redacts credential errors", async () => {
  const { harness, store } = await setup([identity], 401);
  const pending = harness.behavior.runCli(["identity", "add"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  harness.behavior.submitInteraction(
    harness.inspection.pendingInteractions[0].id,
    { ...identity, name: "new" },
  );
  const reopened = await cancelReopened(harness);
  const result = await pending;
  expect(result.stdout).toBe("Cancelled\n");
  expect(reopened.error).toContain("401");
  expect(await store.load()).toHaveLength(1);
  for (const secret of [value, clientSecret, "fixture-access-token"])
    expect(JSON.stringify(result)).not.toContain(secret);
});

test("expiry schedule sends reminders at 14 and zero days only", async () => {
  const items = [14, 0, 7].map((n) => ({
    ...identity,
    name: `expiry-${n}`,
    clientSecretExpiresAt: new Date(Date.now() + n * 86400000).toISOString(),
  }));
  const { harness } = await setup(items);
  harness.inspection.sdk.stub("plugins.callRpc", async () => ({
    ok: true,
    channels: [],
  }));
  await harness.behavior.runSchedule("expiry");
  const calls = harness.inspection.sdk.callsTo("plugins.callRpc");
  expect(calls).toHaveLength(2);
  const output = JSON.stringify(calls);
  expect(output).toContain("expiry-14");
  expect(output).toContain("expiry-0");
  expect(output).not.toContain("expiry-7");
  expect(output).not.toContain(clientSecret);
});

test("failed auto-inject is safe and sends one notification per identity per hour, including ACP", async () => {
  const { harness } = await setup([identity], 401);
  harness.inspection.sdk.stub("plugins.callRpc", async () => ({
    ok: true,
    channels: [],
  }));
  for (const provider of ["acp-test", "codex"]) {
    expect(
      await harness.behavior.resolveProviderEnv(provider, {
        threadId: "t",
        projectId: "p",
        hostId: "remote",
      }),
    ).toEqual([]);
  }
  await vi.waitFor(() =>
    expect(harness.inspection.sdk.callsTo("plugins.callRpc")).toHaveLength(1),
  );
  expect(JSON.stringify(harness.inspection.logEntries)).not.toContain(
    clientSecret,
  );
});

test("error envelopes mask known secret values accidentally used as a key name", async () => {
  const { harness } = await setup();
  await harness.behavior.runCli(["list"]);
  const result = await harness.behavior.runCli(["get", value, "--json"]);
  expect(result.exitCode).toBe(1);
  expect(JSON.stringify(result)).not.toContain(value);
});

for (const action of ["add", "update"]) {
  for (const credential of ["x", "xy", "xyz", "123456789012345"]) {
    test(`identity ${action} rejects a ${credential.length}-character Client Secret`, async () => {
      const { harness, store } = await setup();
      const before = await readFile(join(store.dir, "identities.json"), "utf8");
      const pending = harness.behavior.runCli(
        ["identity", action, ...(action === "update" ? ["fixture"] : [])],
        { threadId: "t" },
      );
      await vi.waitFor(() =>
        expect(harness.inspection.pendingInteractions).toHaveLength(1),
      );
      harness.behavior.submitInteraction(
        harness.inspection.pendingInteractions[0].id,
        {
          ...identity,
          name: action === "add" ? "new" : "fixture",
          clientSecret: credential,
        },
      );
      const reopened = await cancelReopened(harness);
      const result = await pending;
      expect(result.stdout).toBe("Cancelled\n");
      expect(reopened.error).toContain("Invalid identity fields");
      expect(await readFile(join(store.dir, "identities.json"), "utf8")).toBe(
        before,
      );
    });
  }
}

const metadataWithCredential: Array<[string, Partial<Identity>]> = [
  ["name", { name: `prefix-${clientSecret}-suffix` }],
  ["Client ID", { clientId: `prefix-${clientSecret}` }],
  ["Infisical project ID", { infisicalProjectId: `${clientSecret}-suffix` }],
  ["environment", { environment: `prefix-${clientSecret}` }],
  ["secret path", { secretPaths: ["/safe", `/folder/${clientSecret}`] }],
  ["keys", { keys: [`KEY_${clientSecret}`] }],
  [
    "git match",
    {
      gitMappings: [
        { match: `git.example/${clientSecret}`, key: "KEY", username: "git" },
      ],
    },
  ],
  [
    "git key",
    {
      gitMappings: [
        { match: "git.example/owner", key: clientSecret, username: "git" },
      ],
    },
  ],
  [
    "git username",
    {
      gitMappings: [
        { match: "git.example/owner", key: "KEY", username: clientSecret },
      ],
    },
  ],
];
for (const action of ["add", "update"]) {
  for (const [field, patch] of metadataWithCredential) {
    test(`identity ${action} rejects Client Secret contained in ${field}`, async () => {
      const { harness, store } = await setup();
      const before = await readFile(join(store.dir, "identities.json"), "utf8");
      const pending = harness.behavior.runCli(
        ["identity", action, ...(action === "update" ? ["fixture"] : [])],
        { threadId: "t" },
      );
      await vi.waitFor(() =>
        expect(harness.inspection.pendingInteractions).toHaveLength(1),
      );
      harness.behavior.submitInteraction(
        harness.inspection.pendingInteractions[0].id,
        {
          ...identity,
          name: action === "add" ? "new" : "fixture",
          ...patch,
          clientSecret: action === "update" ? "" : clientSecret,
        },
      );
      const reopened = await cancelReopened(harness);
      const result = await pending;
      expect(result.stdout).toBe("Cancelled\n");
      expect(reopened.error).toContain("Invalid identity fields");
      expect(
        JSON.stringify([result, harness.inspection.logEntries]),
      ).not.toContain(clientSecret);
      expect(await readFile(join(store.dir, "identities.json"), "utf8")).toBe(
        before,
      );
      await expect(store.save([{ ...identity, ...patch }])).rejects.toThrow(
        "must not appear in identity metadata",
      );
    });
  }
}

test("doctor flags invalid stored identities and skips them without printing their fields", async () => {
  const invalid = [
    { ...identity, name: "xyz", clientSecret: "xyz" },
    ...metadataWithCredential.map(([, patch]) => ({
      ...identity,
      name: "invalid-stored-record",
      ...patch,
    })),
  ];
  const { harness, store } = await setup(
    [identity, ...invalid],
    200,
    undefined,
    true,
  );
  expect(await store.load()).toEqual([identity]);
  const result = await harness.behavior.runCli(["doctor"]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain("10 invalid stored identities skipped");
  expect(result.stdout).toContain("✓ signed in");
  const listed = await harness.behavior.runCli(["identity", "list", "--json"]);
  expect(JSON.parse(listed.stdout)).toHaveLength(1);
  const output = JSON.stringify([
    result,
    listed,
    harness.inspection.logEntries,
  ]);
  for (const forbidden of ["xyz", clientSecret, "invalid-stored-record"])
    expect(output).not.toContain(forbidden);
  // Loading does not rewrite or silently delete the invalid disk records.
  expect(
    JSON.parse(await readFile(join(store.dir, "identities.json"), "utf8")),
  ).toHaveLength(11);
});

test("doctor redacts warnings from identities without auto-inject", async () => {
  const { harness } = await setup([{ ...identity, autoInject: false }], 200, [
    { secretKey: `LD_${value}`, secretValue: value },
  ]);
  const result = await harness.behavior.runCli(["doctor"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("invalid or protected");
  for (const secret of [value, clientSecret, "fixture-access-token"])
    expect(
      JSON.stringify([result, harness.inspection.logEntries]),
    ).not.toContain(secret);
});

test("list redacts warnings, keys and metadata before JSON serialization", async () => {
  const escapedValue = 'sensitive-"quoted"-value';
  const { harness } = await setup(
    [{ ...identity, autoInject: false, environment: escapedValue }],
    200,
    [
      { secretKey: `LD_${value}`, secretValue: value },
      { secretKey: "VALID_VALUE", secretValue: "VALID_VALUE" },
      { secretKey: "ESCAPED", secretValue: escapedValue },
    ],
  );
  for (const args of [["list"], ["list", "--json"]]) {
    const result = await harness.behavior.runCli(args);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.warnings.join()).toContain("invalid or protected");
    for (const secret of [
      value,
      "VALID_VALUE",
      escapedValue,
      clientSecret,
      "fixture-access-token",
    ])
      expect(
        JSON.stringify([parsed, harness.inspection.logEntries]),
      ).not.toContain(secret);
    expect(parsed.identities[0].environment).toBe("[infisical:ESCAPED]");
  }
});

test("2 CLI --identity selects one conflicting project identity", async () => {
  const { harness } = await setup(
    ["first", "second"].map((name) => ({
      ...identity,
      name,
      autoInject: false,
      scope: { kind: "project" as const, projectId: "p" },
    })),
  );
  const ctx = { projectId: "p" };
  const conflict = await harness.behavior.runCli(["list", "--json"], ctx);
  expect(conflict.exitCode).toBe(1);
  expect(conflict.stderr).toMatch(/first.*second/);
  expect(
    (await harness.behavior.runCli(["get", "KEY", "--identity", "second"], ctx))
      .stdout,
  ).toBe(value + "\n");
  harness.inspection.sdk.stub("system.config", async () => ({
    primaryHostId: "server",
  }));
  const selected = await harness.behavior.runCli(
    [
      "run",
      "--identity",
      "first",
      "--",
      process.execPath,
      "-e",
      "console.log(process.env.KEY)",
    ],
    ctx,
  );
  expect(selected).toMatchObject({ exitCode: 0, stdout: "[infisical:KEY]\n" });
});

test("7 remote CLI git-credential returns mapped credentials and quit for a miss", async () => {
  const { harness } = await setup([
    {
      ...identity,
      readable: false,
      autoInject: false,
      gitMappings: [
        { match: "git.example/owner", key: "KEY", username: "git" },
      ],
    },
  ]);
  harness.inspection.sdk.stub("system.config", async () => ({
    primaryHostId: "server",
  }));
  harness.inspection.sdk.stub("threads.get", async () => ({
    environmentId: "env",
  }));
  harness.inspection.sdk.stub("environments.get", async () => ({
    hostId: "remote",
  }));
  const ctx = { threadId: "t", projectId: "p" };
  const args = [
    "git-credential",
    "get",
    "--protocol",
    "https",
    "--host",
    "git.example",
    "--path",
  ];
  expect(
    await harness.behavior.runCli([...args, "owner/repo"], ctx),
  ).toMatchObject({
    exitCode: 0,
    stdout: `username=git\npassword=${value}\n`,
  });
  expect(
    (await harness.behavior.runCli([...args, "other/repo"], ctx)).stdout,
  ).toBe("quit=1\n");
});

test("12 list and run warn for invalid/protected names and short values", async () => {
  const skipped = [
    "---",
    "PATH",
    "HOME",
    "SHELL",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
  ];
  const { harness } = await setup([identity], 200, [
    ...skipped.map((secretKey) => ({ secretKey, secretValue: value })),
    { secretKey: "SHORT", secretValue: "abc" },
  ]);
  const listing = JSON.parse(
    (await harness.behavior.runCli(["list", "--json"])).stdout,
  );
  expect(listing.identities[0].keys).toEqual(["SHORT"]);
  for (const name of skipped)
    expect(listing.warnings.join("\n")).toContain(
      `skipped ${name}: invalid or protected`,
    );
  harness.inspection.sdk.stub("system.config", async () => ({
    primaryHostId: "server",
  }));
  const result = await harness.behavior.runCli([
    "run",
    "--",
    process.execPath,
    "-e",
    "console.log(process.env.SHORT, process.env['---'], process.env.LD_PRELOAD, process.env.DYLD_INSERT_LIBRARIES)",
  ]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("abc undefined undefined undefined\n");
  for (const name of skipped)
    expect(result.stderr).toContain(`skipped ${name}: invalid or protected`);
  expect(result.stderr).toContain(
    "Key SHORT: value under 4 characters cannot be masked",
  );
});

test("13 doctor CLI reports expiry days, reachability, v4 and failed login", async () => {
  const expires = new Date(Date.now() + 7 * 86400000).toISOString();
  const { harness } = await setup([
    { ...identity, clientSecretExpiresAt: expires },
  ]);
  const result = await harness.behavior.runCli(["doctor"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toMatch(
    /reachability OK; TLS local HTTP; v4 route present/,
  );
  expect(result.stdout).toMatch(
    /✓ signed in; folder list OK; v4 present;.*expires in 7 days/,
  );
  expect(
    JSON.parse((await harness.behavior.runCli(["list", "--json"])).stdout)
      .identities[0].daysUntilExpiry,
  ).toBe(7);
  const failed = await setup([identity], 401);
  const error = await failed.harness.behavior.runCli(["doctor"]);
  expect(error.exitCode).toBe(1);
  expect(error.stdout).toContain("identity fixture");
  expect(error.stdout).toContain("identity update");
});

test("run masks credential-bearing short-value warning names", async () => {
  const credential = "CLIENT_CREDENTIAL_VALUE";
  const { harness } = await setup(
    [{ ...identity, clientSecret: credential }],
    200,
    [{ secretKey: credential, secretValue: "abc" }],
  );
  harness.inspection.sdk.stub("system.config", async () => ({
    primaryHostId: "server",
  }));
  const result = await harness.behavior.runCli([
    "run",
    "--",
    process.execPath,
    "-e",
    "process.exit()",
  ]);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain("value under 4 characters");
  expect(JSON.stringify([result, harness.inspection.logEntries])).not.toContain(
    credential,
  );
});

test("multi-folder update prefills paths, validates each once, and list reports secretPaths", async () => {
  const paths = ["/a", "/b/**"];
  const { harness, store, requests } = await setup(
    [{ ...identity, secretPaths: paths }],
    200,
    [],
    false,
    {
      "/a": {
        secrets: [{ secretKey: "A", secretValue: value, secretPath: "/a" }],
      },
      "/b": {
        secrets: [
          {
            secretKey: "B",
            secretValue: "other-sensitive-value",
            secretPath: "/b/c",
          },
        ],
      },
    },
  );
  const pending = harness.behavior.runCli(["identity", "update", "fixture"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  const form = harness.inspection.pendingInteractions[0];
  expect(form.payload).toMatchObject({
    defaults: { secretPaths: paths, clientSecret: "" },
  });
  harness.behavior.submitInteraction(form.id, {
    ...identity,
    secretPaths: paths,
    clientSecret: "",
  });
  expect((await pending).exitCode).toBe(0);
  expect(
    requests
      .filter((r) => r.includes("/api/v4/secrets"))
      .map((r) => new URL(r, "http://fixture").searchParams.get("secretPath"))
      .sort(),
  ).toEqual(["/a", "/b"]);
  expect((await store.load())[0].secretPaths).toEqual(paths);
  const outputs = [];
  for (const command of [
    ["identity", "list", "--json"],
    ["list", "--json"],
  ]) {
    const output = await harness.behavior.runCli(command);
    expect(output.exitCode).toBe(0);
    expect(output.stdout).toContain('"secretPaths"');
    expect(output.stdout).toContain("/b/**");
    outputs.push(output);
  }
  const report = await harness.behavior.runCli(["doctor"]);
  expect(report.exitCode).toBe(0);
  expect(report.stdout).toMatch(/folder \/a.*OK/);
  expect(report.stdout).toMatch(/folder \/b\/\*\*.*OK/);
  outputs.push(report);
  for (const secret of [value, clientSecret, "other-sensitive-value"])
    expect(JSON.stringify(outputs)).not.toContain(secret);
});

test("doctor names successful and failed folders, and failed form validation saves nothing", async () => {
  const { harness, store } = await setup(
    [{ ...identity, secretPaths: ["/a", "/b/**"] }],
    200,
    [],
    false,
    {
      "/a": { secrets: [] },
      "/b": { status: 403, secrets: [] },
    },
  );
  const report = await harness.behavior.runCli(["doctor"]);
  expect(report.exitCode).toBe(1);
  expect(report.stdout).toMatch(/folder \/a.*OK/);
  expect(report.stdout).toMatch(/folder \/b\/\*\*.*failed/);
  const before = await readFile(join(store.dir, "identities.json"), "utf8");
  const pending = harness.behavior.runCli(["identity", "add"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  harness.behavior.submitInteraction(
    harness.inspection.pendingInteractions[0].id,
    { ...identity, name: "new", secretPaths: ["/a", "/b/**"] },
  );
  const reopened = await cancelReopened(harness);
  const result = await pending;
  expect(result.stdout).toBe("Cancelled\n");
  expect(reopened.error).toContain("read access");
  expect(await readFile(join(store.dir, "identities.json"), "utf8")).toBe(
    before,
  );
  expect(
    JSON.stringify([report, result, harness.inspection.logEntries]),
  ).not.toContain(clientSecret);
});

test("--identity cannot resolve a conflict inside the selected identity", async () => {
  const { harness } = await setup(
    [{ ...identity, secretPaths: ["/a", "/b/**"] }],
    200,
    [],
    false,
    {
      "/a": {
        secrets: [{ secretKey: "KEY", secretValue: value, secretPath: "/a" }],
      },
      "/b": {
        secrets: [
          {
            secretKey: "KEY",
            secretValue: "child-sensitive-value",
            secretPath: "/b/c",
          },
        ],
      },
    },
  );
  const result = await harness.behavior.runCli([
    "get",
    "KEY",
    "--identity",
    "fixture",
  ]);
  expect(result.exitCode).toBe(1);
  for (const text of ["fixture", "KEY", "/a", "/b/c"])
    expect(result.stderr).toContain(text);
  for (const secret of [value, "child-sensitive-value", clientSecret])
    expect(
      JSON.stringify([result, harness.inspection.logEntries]),
    ).not.toContain(secret);
});

test("overlap form rejection explains paths and saves nothing without leaking credentials", async () => {
  const { harness, store, requests } = await setup();
  const pending = harness.behavior.runCli(["identity", "add"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  harness.behavior.submitInteraction(
    harness.inspection.pendingInteractions[0].id,
    { ...identity, name: "overlap", secretPaths: ["/a/**", "/a/c"] },
  );
  const reopened = await cancelReopened(harness);
  const result = await pending;
  expect(result.stdout).toBe("Cancelled\n");
  expect(reopened.error).toContain("Invalid identity fields");
  expect(JSON.stringify(result)).not.toContain(clientSecret);
  expect(await store.load()).toHaveLength(1);
  expect(requests).toHaveLength(0);
});

test("UX: stored-secret checks return counts only; fresh secret checks return names, never values", async () => {
  const { harness, store } = await setup();
  const before = await store.load();
  const stored = await harness.behavior.callRpc("identity.check", {
    draft: { ...identity, clientSecret: "" },
    existingName: "fixture",
  });
  expect(stored).toMatchObject({ ok: true, folders: [{ keyCount: 1 }] });
  expect(JSON.stringify(stored)).not.toContain("KEY");
  const fresh = await harness.behavior.callRpc("identity.check", {
    draft: identity,
  });
  expect(fresh).toMatchObject({ folders: [{ keyNames: ["KEY"] }] });
  for (const output of [stored, fresh])
    for (const forbidden of [value, clientSecret, "fixture-access-token"])
      expect(JSON.stringify(output)).not.toContain(forbidden);
  expect(await store.load()).toEqual(before);
});
test("UX: rejected login pauses checks of that secret for 5 minutes without hitting Infisical", async () => {
  const { harness, requests } = await setup([identity], 401);
  const input = { draft: identity };
  expect(await harness.behavior.callRpc("identity.check", input)).toMatchObject(
    { ok: false, field: "clientSecret", code: "rejected" },
  );
  const count = requests.length;
  expect(await harness.behavior.callRpc("identity.check", input)).toMatchObject(
    {
      ok: false,
      code: "paused",
      message: expect.stringContaining("5 min"),
    },
  );
  // Settings checks of the saved identity are paused too: no new sign-in.
  await harness.behavior.callRpc("checks.run", {});
  expect(requests.length).toBe(count);
});
test("UX: Never loads, round-trips and does not send expiry reminders", async () => {
  const { harness, store } = await setup([
    { ...identity, clientSecretExpiresAt: null },
  ]);
  expect((await store.load())[0].clientSecretExpiresAt).toBeNull();
  const notify = vi.fn(async () => ({ ok: true, channels: [] }));
  harness.inspection.sdk.stub("plugins.callRpc", notify);
  await harness.behavior.runSchedule("expiry");
  expect(notify).not.toHaveBeenCalled();
  expect((await harness.behavior.runCli(["doctor"])).stdout).toContain(
    "never expires",
  );
  expect(
    JSON.stringify(await harness.behavior.callRpc("identities.list", {})),
  ).toContain('"expiresAt":null');
});
test("UX: renamed update reopens, strips secret, and saves nothing", async () => {
  const { harness, store } = await setup();
  const before = await store.load();
  const pending = harness.behavior.runCli(["identity", "update", "fixture"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  const f = harness.inspection.pendingInteractions[0];
  harness.behavior.submitInteraction(f.id, {
    ...identity,
    name: "renamed",
    clientSecret: "",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions[0]?.id).not.toBe(f.id),
  );
  const reopened = harness.inspection.pendingInteractions[0];
  expect(reopened.payload).toMatchObject({
    error: "To rename, remove this identity and add it again.",
    defaults: { name: "fixture", clientSecret: "" },
  });
  expect(await store.load()).toEqual(before);
  harness.behavior.cancelInteraction(reopened.id);
  await pending;
});
test("UX: RPC contract has no identity write path, checks and reads never mutate", async () => {
  const { contract } = await import("../src/contracts");
  expect(Object.keys(contract).sort()).toEqual([
    "activity.list",
    "checks.run",
    "identities.list",
    "identity.check",
    "identity.openForm",
    "status.get",
  ]);
  const { harness, store } = await setup();
  const before = await store.load();
  for (const method of [
    "activity.list",
    "checks.run",
    "identities.list",
    "status.get",
  ])
    await harness.behavior.callRpc(method, {});
  expect(await store.load()).toEqual(before);
});
test("UX: timeline description of valid and malicious forms excludes credentials and key names", async () => {
  const { harness } = await setup();
  const pending = harness.behavior.runCli(["identity", "add"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  const f = harness.inspection.pendingInteractions[0];
  for (const input of [
    { ...identity, name: "new" },
    { ...identity, name: clientSecret },
  ]) {
    const description = await f.describeSubmission!(input);
    for (const forbidden of [
      clientSecret,
      identity.clientId,
      identity.infisicalProjectId,
      "KEY",
      value,
    ])
      expect(JSON.stringify(description)).not.toContain(forbidden);
  }
  harness.behavior.cancelInteraction(f.id);
  await pending;
});

test("UX: Settings opens the selected idle thread, writes only after submission, and never spawns", async () => {
  const { harness, store } = await setup();
  const before = await store.load();
  harness.inspection.sdk.stub("threads.get", async () =>
    makeThreadResponse({ id: "chosen", projectId: "p" }),
  );
  expect(
    await harness.behavior.callRpc("identity.openForm", {
      action: "update",
      name: "fixture",
      threadId: "chosen",
    }),
  ).toEqual({ threadId: "chosen", busy: false });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  expect(harness.inspection.pendingInteractions[0].threadId).toBe("chosen");
  expect(await store.load()).toEqual(before);
  expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  const busy = await harness.behavior.callRpc("identity.openForm", {
    action: "add",
    threadId: "chosen",
  });
  expect(busy).toMatchObject({ busy: true });
  harness.behavior.cancelInteraction(
    harness.inspection.pendingInteractions[0].id,
  );
});

test("UX conversion: list, identity list and saved Settings checks show aliases; stored draft remains count-only", async () => {
  const { harness } = await setup([identity], 200, [
    { secretKey: "github-deploy-pat", secretValue: value },
  ]);
  const list = JSON.parse(
    (await harness.behavior.runCli(["list", "--json"])).stdout,
  );
  expect(list.identities[0]).toMatchObject({
    keys: ["GITHUB_DEPLOY_PAT"],
    keyAliases: ["github-deploy-pat → GITHUB_DEPLOY_PAT"],
  });
  const identities = JSON.parse(
    (await harness.behavior.runCli(["identity", "list", "--json"])).stdout,
  );
  expect(identities[0].keyAliases).toEqual([
    "github-deploy-pat → GITHUB_DEPLOY_PAT",
  ]);
  const settings = await harness.behavior.callRpc("identities.list", {});
  expect(settings).toMatchObject({
    items: [{ lastCheck: { folders: [{ keyNames: ["github-deploy-pat"] }] } }],
  });
  const draft = await harness.behavior.callRpc("identity.check", {
    draft: { ...identity, clientSecret: "" },
    existingName: "fixture",
    savedConfiguration: true,
  });
  expect(JSON.stringify(draft)).not.toContain("github-deploy-pat");
  expect(JSON.stringify(draft)).not.toContain(value);
  expect(
    (await harness.behavior.runCli(["get", "GITHUB_DEPLOY_PAT"])).stdout,
  ).toBe(value + "\n");
  expect(
    (await harness.behavior.runCli(["get", "github-deploy-pat"])).stdout,
  ).toBe(value + "\n");
});

test("UX: invalid metadata is retained for correction, but pasted credentials never reappear in defaults", async () => {
  const { harness } = await setup();
  const pending = harness.behavior.runCli(["identity", "add"], {
    threadId: "t",
  });
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions).toHaveLength(1),
  );
  harness.behavior.submitInteraction(
    harness.inspection.pendingInteractions[0].id,
    {
      ...identity,
      name: "INVALID",
      environment: "dev",
      secretPaths: ["/safe", `/${clientSecret}`],
    },
  );
  await vi.waitFor(() =>
    expect(harness.inspection.pendingInteractions[0]?.payload).toHaveProperty(
      "error",
      expect.stringMatching(/.+/),
    ),
  );
  const reopened = harness.inspection.pendingInteractions[0];
  expect(reopened.payload).toMatchObject({
    defaults: { name: "INVALID", environment: "dev", clientSecret: "" },
  });
  expect(JSON.stringify(reopened.payload)).not.toContain(clientSecret);
  harness.behavior.cancelInteraction(reopened.id);
  await pending;
});

test("UX: doctor JSON reports invalid storage and recent use contains only safe audit metadata", async () => {
  const { harness, store } = await setup(
    [identity, { ...identity, name: "INVALID" }],
    200,
    [{ secretKey: "plane", secretValue: value }],
    true,
  );
  const result = await harness.behavior.runCli(["doctor", "--json"]);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    checks: expect.arrayContaining([
      {
        check: "storage",
        status: "fail",
        detail: expect.stringContaining("1 invalid"),
      },
    ]),
  });
  await store.audit({
    command: "run",
    identities: ["fixture"],
    argv0: "git",
    exitCode: 0,
    threadId: "t",
  });
  const activity = await harness.behavior.callRpc("activity.list", {});
  expect(activity).toMatchObject([
    {
      command: "run",
      identities: ["fixture"],
      argv0: "git",
      threadId: "t",
      exitCode: 0,
    },
  ]);
  for (const secret of [value, clientSecret, "fixture-access-token"])
    expect(JSON.stringify(activity)).not.toContain(secret);
});

for (const hour of [0, 23])
  test(`review: calendar expiry reaches CLI, Settings metadata and reminders at local hour ${hour}`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2030, 0, 15, hour, 55));
    try {
      const { harness } = await setup([
        {
          ...identity,
          name: "in-14-days",
          clientSecretExpiresAt: "2030-01-29",
        },
        { ...identity, name: "today", clientSecretExpiresAt: "2030-01-15" },
        { ...identity, name: "no-expiry", clientSecretExpiresAt: null },
      ]);
      const listed = JSON.parse(
        (await harness.behavior.runCli(["identity", "list", "--json"])).stdout,
      );
      expect(
        listed.map(
          (i: { daysUntilExpiry: number | null }) => i.daysUntilExpiry,
        ),
      ).toEqual([14, 0, null]);
      const settings = await harness.behavior.callRpc("identities.list", {});
      expect(settings).toMatchObject({
        items: [
          { daysUntilExpiry: 14 },
          { daysUntilExpiry: 0 },
          { daysUntilExpiry: null },
        ],
      });
      const table = await harness.behavior.runCli(["identity", "list"]);
      expect(table.stdout).toContain("2030-01-15");
      const doctor = await harness.behavior.runCli(["doctor"]);
      expect(doctor.stdout).toContain("expires 2030-01-15 (expires in 0 days)");
      expect(doctor.stdout).toContain(
        "expires 2030-01-29 (expires in 14 days)",
      );
      harness.inspection.sdk.stub("plugins.callRpc", async () => ({
        ok: true,
        channels: [],
      }));
      await harness.behavior.runSchedule("expiry");
      const reminders = JSON.stringify(
        harness.inspection.sdk.callsTo("plugins.callRpc"),
      );
      expect(harness.inspection.sdk.callsTo("plugins.callRpc")).toHaveLength(2);
      expect(reminders).toContain("expires on 2030-01-15");
      expect(reminders).toContain("expires on 2030-01-29");
      expect(reminders).not.toContain("no-expiry");
    } finally {
      vi.useRealTimers();
    }
  });

test.each([false, true])(
  "all providers receive nonsecret git env independent of autoInject; run supplies the fallback (inherited config: %s)",
  async (inherited) => {
    if (inherited) {
      vi.stubEnv("GIT_CONFIG_COUNT", "2");
      for (const index of [0, 1]) {
        vi.stubEnv(`GIT_CONFIG_KEY_${index}`, "x.y");
        vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, "z");
      }
    }
    const { harness } = await setup([
      {
        ...identity,
        autoInject: false,
        gitMappings: [
          { match: "git.test/Team", key: "KEY", username: "agent" },
        ],
      },
    ]);
    for (const provider of ["claude-code", "codex", "pi", "acp-test"]) {
      const entries = await harness.behavior.resolveProviderEnv(provider, {
        threadId: "t",
        projectId: "p",
        hostId: "remote",
      });
      expect(entries).toHaveLength(6);
      expect(JSON.stringify(entries)).not.toContain("--identity");
      expect(entries.find((e) => e.name === "GIT_CONFIG_COUNT")?.value).toBe(
        "2",
      );
      expect(JSON.stringify(entries)).not.toContain(value);
    }
    harness.inspection.sdk.stub("system.config", async () => ({
      primaryHostId: "server",
    }));
    const result = await harness.behavior.runCli([
      "run",
      "--",
      process.execPath,
      "-e",
      'process.stdout.write(process.env.GIT_CONFIG_COUNT+":"+process.env.GIT_CONFIG_VALUE_0)',
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("2:");
    const owner = await harness.behavior.runCli([
      "git-credential",
      "get",
      "--protocol",
      "https",
      "--host",
      "git.test",
      "--path",
      "Team",
    ]);
    expect(owner.stdout).toContain("password=" + value);
    const other = await harness.behavior.runCli([
      "git-credential",
      "get",
      "--protocol",
      "https",
      "--host",
      "git.test",
      "--path",
      "team",
    ]);
    expect(other.stdout).toBe("quit=1\n");
  },
);
test("provider budget keeps secret order and omits the complete git set with diagnostics", async () => {
  const secrets = Array.from({ length: 29 }, (_, i) => ({
    secretKey: "K" + i,
    secretValue: "value-" + i,
  }));
  const { harness } = await setup(
    [
      {
        ...identity,
        gitMappings: [{ match: "git.test/Team", key: "K0", username: "agent" }],
      },
    ],
    200,
    secrets,
  );
  const entries = await harness.behavior.resolveProviderEnv("codex", {
    threadId: "t",
    projectId: "p",
    hostId: "remote",
  });
  expect(entries.map((e) => e.name)).toEqual(secrets.map((s) => s.secretKey));
  const list = await harness.behavior.runCli(["list", "--json"]);
  expect(JSON.parse(list.stdout).warnings.join("")).toContain("32-entry");
  // Settings shows git warnings from the last full check, not from status.get.
  expect(
    JSON.stringify(await harness.behavior.callRpc("status.get", {})),
  ).not.toContain("32-entry");
  await harness.behavior.callRpc("checks.run", {});
  const status = await harness.behavior.callRpc("status.get", {});
  expect(JSON.stringify(status)).toContain("32-entry");
});

test.each([
  { selection: ["fixture"] },
  { selection: ["fixture", "also-selected"] },
])(
  "run identity selection $selection survives the real git helper callback with conflicting applicable mappings",
  async ({ selection }) => {
    const { dir, harness } = await setup([
      { ...identity, name: "also-selected", keys: [], gitMappings: [] },
      {
        ...identity,
        gitMappings: [
          { match: "git.test/Team", key: "KEY", username: "selected" },
        ],
      },
      {
        ...identity,
        name: "other",
        gitMappings: [
          { match: "git.test/Team", key: "KEY", username: "wrong" },
        ],
      },
    ]);
    harness.inspection.sdk.stub("system.config", async () => ({
      primaryHostId: "server",
    }));
    // Bridge only the bb executable boundary; use real CLI handlers, git env builder,
    // shell helper, git credential fill, applicability and credential lookup.
    const callbacks: string[][] = [];
    const bridge = createServer(async (req, res) => {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const argv: string[] = JSON.parse(body);
        callbacks.push(argv);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(await harness.behavior.runCli(argv.slice(1))));
      } catch {
        res.statusCode = 500;
        res.end("{}");
      }
    });
    // Outlive the client's pooled connection: Node's 5 s default races it (ECONNRESET).
    bridge.keepAliveTimeout = 60_000;
    await new Promise<void>((resolve) =>
      bridge.listen(0, "127.0.0.1", resolve),
    );
    cleanup.push(async () => {
      bridge.closeAllConnections();
      await new Promise<void>((resolve) => bridge.close(() => resolve()));
    });
    const address = bridge.address();
    if (!address || typeof address === "string")
      throw Error("Missing test bridge address");
    const cli = join(dir, "fake-bb.mjs");
    await writeFile(
      cli,
      `#!${process.execPath}\nconst r = await fetch(${JSON.stringify(`http://127.0.0.1:${address.port}`)}, {method:'POST', body:JSON.stringify(process.argv.slice(2))}); const result=await r.json(); process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || ''); process.exitCode=result.exitCode ?? 1;\n`,
      { mode: 0o700 },
    );
    const global = join(dir, "gitconfig");
    await writeFile(global, "[credential]\n\thelper =\n");
    const invoke = `const {spawnSync}=require('node:child_process'); const result=spawnSync('git',['credential','fill'],{env:{...process.env,BB_CLI:${JSON.stringify(cli)},HOME:${JSON.stringify(dir)},XDG_CONFIG_HOME:${JSON.stringify(dir)},GIT_CONFIG_GLOBAL:${JSON.stringify(global)},GIT_CONFIG_NOSYSTEM:'1'},input:'protocol=https\\nhost=git.test\\npath=Team/repo\\n\\n',encoding:'utf8'});process.stdout.write(result.stdout);process.stderr.write(result.stderr);process.exitCode=result.status;`;
    const result = await harness.behavior.runCli([
      "run",
      ...selection.flatMap((name) => ["--identity", name]),
      "--",
      process.execPath,
      "-e",
      invoke,
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("username=selected");
    expect(result.stdout).not.toContain(value);
    expect(callbacks).toEqual([
      [
        "infisical",
        "git-credential",
        "get",
        "--protocol",
        "https",
        "--host",
        "git.test",
        "--path",
        "Team",
        ...selection.flatMap((name) => ["--identity", name]),
      ],
    ]);
  },
);

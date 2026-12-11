import { tempDir } from "./temp";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createServer, type Server } from "node:http";
import { readFile, stat, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  identitySchema,
  Client,
  merge,
  maskFor,
  validKey,
  Store,
  run,
  autoEntries,
  getValue,
  credential,
  checkHost,
  doctor,
} from "../src/engine";
const secret = "fixture-sensitive-abcdef";
export const identity = (name = "global", project = false) => ({
  name,
  siteUrl: url,
  scope: project
    ? { kind: "project" as const, projectId: "p" }
    : { kind: "global" as const },
  clientId: name,
  clientSecret: "fixture-client-secret",
  clientSecretExpiresAt: "2030-01-01",
  infisicalProjectId: name,
  environment: "prod",
  secretPaths: ["/"],
  readable: true,
  autoInject: false,
  gitMappings: [{ match: "git.example/owner", key: "KEY", username: "git" }],
});
let server: Server,
  url: string,
  logins: number,
  lists: number,
  tag: string,
  status: number,
  unauthorized: boolean,
  headers: string[],
  queries: URLSearchParams[];
let multi = false,
  duplicate = false,
  recursiveDuplicate = false,
  metadataLeak = false;
let pendingLists: Array<() => void> = [];
beforeEach(async () => {
  logins = lists = 0;
  multi = duplicate = recursiveDuplicate = metadataLeak = false;
  pendingLists = [];
  tag = '"one"';
  status = 200;
  unauthorized = false;
  headers = [];
  queries = [];
  server = createServer(async (req, res) => {
    if (req.url?.includes("/login")) {
      logins++;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ accessToken: "fixture-access-token", expiresIn: 100 }),
      );
      return;
    }
    lists++;
    headers.push(String(req.headers["if-none-match"] ?? ""));
    queries.push(new URL(req.url!, url).searchParams);
    if (multi) {
      const path = queries.at(-1)!.get("secretPath")!;
      const etag = `"${path}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304).end();
        return;
      }
      pendingLists.push(() => {
        res.setHeader("etag", etag);
        res.end(
          JSON.stringify({
            imports:
              path === "/a"
                ? [
                    {
                      secretPath: "/source-one",
                      secrets: [
                        {
                          secretKey: "A",
                          secretValue: "first-import",
                          secretPath: "/source-one",
                        },
                      ],
                    },
                    {
                      secretPath: "/source-two",
                      secrets: [
                        {
                          secretKey: "A",
                          secretValue: "last-import",
                          secretPath: "/source-two",
                        },
                        {
                          secretKey: "OWN",
                          secretValue: "imported",
                          secretPath: "/source-two",
                        },
                      ],
                    },
                  ]
                : [],
            secrets:
              path === "/a"
                ? [{ secretKey: "OWN", secretValue: secret, secretPath: "/a" }]
                : [
                    {
                      secretKey: "B",
                      secretValue: "base-value",
                      secretPath: "/b",
                    },
                    {
                      secretKey: duplicate
                        ? "OWN"
                        : recursiveDuplicate
                          ? "B"
                          : "C",
                      secretValue: "child-sensitive-value",
                      secretPath: metadataLeak
                        ? "/b/child-sensitive-value"
                        : "/b/c",
                    },
                  ],
          }),
        );
      });
      if (pendingLists.length === 2)
        pendingLists.splice(0).forEach((send) => send());
      return;
    }
    if (unauthorized) {
      unauthorized = false;
      res.writeHead(401).end();
      return;
    }
    if (status !== 200) {
      res.writeHead(status).end("fixture-client-secret");
      return;
    }
    if (req.headers["if-none-match"] === tag) {
      res.writeHead(304).end();
      return;
    }
    res.setHeader("etag", tag);
    res.end(
      JSON.stringify({
        imports: [
          { secrets: [{ secretKey: "IMPORTED", secretValue: "first" }] },
          {
            secrets: [
              { secretKey: "IMPORTED", secretValue: "last" },
              { secretKey: "KEY", secretValue: "import" },
            ],
          },
        ],
        secrets: [
          {
            secretKey: "KEY",
            secretValue: tag === '"one"' ? secret : "changed-value",
          },
        ],
      }),
    );
  });
  // Outlive the client's pooled connection: Node's 5 s default races it (ECONNRESET).
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});
test("1 global then project; run masks project override", async () => {
  const m = merge([
    { identity: identity(), secrets: { KEY: "global-value" } },
    { identity: identity("project", true), secrets: { KEY: secret } },
  ]);
  const r = await run(
    [process.execPath, "-e", "console.log(process.env.KEY)"],
    { ...process.env, ...m.values },
    { mask: maskFor(m.values), timeout: 5000 },
  );
  expect(r).toMatchObject({ exitCode: 0, stdout: "[infisical:KEY]\n" });
});
test("2 same-scope collisions name both; selection narrows", () => {
  expect(() =>
    merge([
      { identity: identity("a", true), secrets: { KEY: secret } },
      { identity: identity("b", true), secrets: { KEY: secret } },
    ]),
  ).toThrow(/a.*b/);
  expect(
    merge([{ identity: identity("a"), secrets: { KEY: secret } }]).values.KEY,
  ).toBe(secret);
});
test("3 masking all variants and short warning", () => {
  const v = "aB+/ secret\nsecond-line";
  const m = maskFor({ KEY: v, SHORT: "abc" });
  for (const x of [
    v,
    v.trim(),
    "second-line",
    JSON.stringify(v).slice(1, -1),
    encodeURIComponent(v),
    Buffer.from(v).toString("hex"),
  ])
    expect(m(x)).toBe("[infisical:KEY]");
  for (let o = 0; o < 3; o++)
    for (const enc of ["base64", "base64url"] as const) {
      const b = Buffer.from(v).subarray(o);
      const x = b
        .toString(enc)
        .replace(/=+$/, "")
        .slice(0, Math.floor(b.length / 3) * 4);
      expect(m(x)).toBe("[infisical:KEY]");
    }
  expect(m("abc")).toBe("abc");
  expect(m.warnings.join()).toContain("SHORT");
});
test("4 revalidates every use; imports and changed ETag", async () => {
  const c = new Client();
  expect((await c.secrets(identity())).IMPORTED).toBe("last");
  expect((await c.secrets(identity())).KEY).toBe(secret);
  expect(headers).toEqual(["", '"one"']);
  tag = '"two"';
  expect((await c.secrets(identity())).KEY).toBe("changed-value");
  for (const q of queries)
    expect(Object.fromEntries(q)).toMatchObject({
      includeImports: "true",
      expandSecretReferences: "true",
      recursive: "false",
      viewSecretValue: "true",
      includePersonalOverrides: "false",
    });
});
test("5 login is single flight and 401 retries once", async () => {
  const c = new Client();
  await Promise.all([c.secrets(identity()), c.secrets(identity())]);
  expect(logins).toBe(1);
  unauthorized = true;
  await c.secrets(identity());
  expect(logins).toBe(2);
});
test("6 timeout kills process group", async () => {
  const r = await run(["sh", "-c", "sleep 100 & sleep 100"], process.env, {
    timeout: 50,
    grace: 20,
    mask: maskFor({}),
  });
  expect(r.exitCode).toBe(124);
});
test("7 remote run refused while text helpers remain usable", () => {
  expect(() => checkHost("remote", "server")).toThrow(
    /run.*only works.*server/,
  );
  checkHost("server", "server");
  expect(
    credential(
      [{ identity: identity(), secrets: { KEY: secret } }],
      "git.example",
      "owner/repo",
    ),
  ).toContain(secret);
});
test("8 run-only get denied and invalid autoInject rejected", async () => {
  const i = { ...identity(), readable: false };
  expect(() =>
    getValue(merge([{ identity: i, secrets: { KEY: secret } }]), "KEY"),
  ).toThrow(/run-only/);
  const dir = await tempDir();
  try {
    await expect(
      new Store(dir).save([{ ...i, autoInject: true }]),
    ).rejects.toThrow(/readable/);
  } finally {
    await rm(dir, { recursive: true });
  }
});
test("9 credential mapping and miss", () => {
  const rows = [{ identity: identity(), secrets: { KEY: secret } }];
  expect(credential(rows, "git.example", "owner/repo")).toBe(
    `username=git\npassword=${secret}\n`,
  );
  expect(credential(rows, "evil", "owner/repo")).toBe("quit=1\n");
});
test("10 auto entries <=32, uppercase names, listing no-op, failures safe", async () => {
  const i = { ...identity(), autoInject: true };
  const c = {
    secrets: async () =>
      Object.fromEntries(
        Array.from({ length: 40 }, (_, n) => [`KEY_${n}`, secret]).concat([
          ["lower", secret],
        ]),
      ),
  };
  expect((await autoEntries([i], c, "t")).length).toBe(32);
  expect(await autoEntries([i], c, null)).toEqual([]);
  expect(
    await autoEntries(
      [i],
      {
        secrets: async () => {
          throw Error(secret);
        },
      },
      "t",
    ),
  ).toEqual([]);
});
test("11 storage atomic 0600, audit no argv or secrets", async () => {
  const dir = await tempDir();
  try {
    const s = new Store(dir);
    await s.save([identity()]);
    expect((await stat(join(dir, "identities.json"))).mode & 0o777).toBe(0o600);
    await s.audit({
      command: "run",
      identities: ["global"],
      argv0: "node",
      exitCode: 0,
    });
    const text = await readFile(join(dir, "run-log.jsonl"), "utf8");
    for (const value of [
      secret,
      "fixture-client-secret",
      "fixture-access-token",
    ])
      expect(text).not.toContain(value);
    expect(await s.load()).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true });
  }
});
test("12 invalid and protected keys skipped", () => {
  for (const k of [
    "---",
    "PATH",
    "HOME",
    "SHELL",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
  ])
    expect(validKey(k)).toBe(false);
  expect(validKey("good_KEY")).toBe(true);
});
test("13 doctor reports failures without response-body secrets", async () => {
  const c = new Client();
  let r = await doctor([identity()], c, true);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toMatch(/signed in.*folder list OK/);
  status = 404;
  r = await doctor([identity()], c, false);
  expect(r.exitCode).toBe(1);
  expect(r.stdout).toContain("server too old");
  expect(r.stdout).not.toContain("fixture-client-secret");
});

test("doctor probes v4 without configured identities and reports old servers", async () => {
  const c = new Client();
  expect((await doctor([], c, true, undefined, url)).stdout).toMatch(
    /reachability.*OK/,
  );
  status = 404;
  const result = await doctor([], c, true, undefined, url);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain("server too old");
});

test("cache isolates folder and key filters for an identity", async () => {
  const c = new Client();
  await c.secrets(identity());
  const filtered = await c.secrets({
    ...identity(),
    secretPaths: ["/other"],
    keys: ["KEY"],
  });
  expect(filtered).toEqual({ KEY: secret });
  expect(headers).toEqual(["", ""]);
});

test("mask includes overwritten values and identity credentials", () => {
  const c = new Client();
  const mask = c.mask([
    { identity: identity(), secrets: { KEY: "global-sensitive-value" } },
    {
      identity: identity("project", true),
      secrets: { KEY: "project-sensitive-value" },
    },
  ]);
  for (const value of [
    "global-sensitive-value",
    "project-sensitive-value",
    "fixture-client-secret",
  ])
    expect(mask(value)).not.toContain(value);
});

test("doctor warns when merged auto-inject exceeds 32 entries", async () => {
  const c = new Client();
  const all = Array.from({ length: 2 }, (_, n) => ({
    ...identity(`auto-${n}`),
    autoInject: true,
  }));
  c.secrets = async (i) =>
    Object.fromEntries(
      Array.from({ length: 20 }, (_, n) => [
        `KEY_${i.name.replace("-", "_").toUpperCase()}_${n}`,
        "fixture-value",
      ]),
    );
  const result = await doctor(all, c, true);
  expect(result.stdout).toContain("first 32");
});

test("auto-inject reports merge conflicts without throwing", async () => {
  const failed: string[] = [];
  const a = { ...identity("a"), autoInject: true };
  const b = { ...identity("b"), autoInject: true };
  expect(
    await autoEntries(
      [a, b],
      { secrets: async () => ({ KEY: secret }) },
      "t",
      (i) => failed.push(i.name),
    ),
  ).toEqual([]);
  expect(failed).toEqual(["a", "b"]);
});

test("legacy identity loads as paths and rewrites only on save", async () => {
  const dir = await tempDir();
  const store = new Store(dir);
  const legacy = { ...identity(), secretPath: "/legacy" };
  delete (legacy as any).secretPaths;
  const original = JSON.stringify([legacy]);
  const file = join(dir, "identities.json");
  await writeFile(file, original);
  const loaded = await store.load();
  expect(loaded[0]).toMatchObject({ secretPaths: ["/legacy"] });
  expect(loaded[0]).not.toHaveProperty("secretPath");
  expect(await readFile(file, "utf8")).toBe(original);
  await store.save(loaded);
  expect(JSON.parse(await readFile(file, "utf8"))[0]).not.toHaveProperty(
    "secretPath",
  );
});

test.each(
  [
    [],
    ["relative"],
    ["/a", "/a"],
    ["/apis/**", "/apis/plane"],
    ["/apis/plane", "/apis/**"],
    ["/apis/**", "/apis"],
    ["/**", "/a"],
    ["/apis/**", "/apis/nested/**"],
    ["/a/", "/a"],
  ].map((paths) => [paths]),
)(
  "rejects empty, relative, duplicate or overlapping paths %j",
  (secretPaths) => {
    expect(
      identitySchema.safeParse({ ...identity(), secretPaths }).success,
    ).toBe(false);
  },
);

test("accepts separate folders and checks every path for the credential", () => {
  expect(
    identitySchema.safeParse({
      ...identity(),
      secretPaths: ["/a", "/ab/**", "/a/c"],
    }).success,
  ).toBe(true);
  expect(
    identitySchema.safeParse({
      ...identity(),
      secretPaths: ["/a", "/" + identity().clientSecret],
    }).success,
  ).toBe(false);
});

test("14 lists multiple paths in parallel, merges imports and revalidates each ETag", async () => {
  multi = true;
  const c = new Client(500);
  const i = { ...identity(), secretPaths: ["/a", "/b/**"] };
  expect(await c.secrets(i)).toEqual({
    A: "last-import",
    OWN: secret,
    B: "base-value",
    C: "child-sensitive-value",
  });
  expect(await c.secrets(i)).toEqual({
    A: "last-import",
    OWN: secret,
    B: "base-value",
    C: "child-sensitive-value",
  });
  expect(logins).toBe(1);
  expect(queries.map((q) => [q.get("secretPath"), q.get("recursive")])).toEqual(
    [
      ["/a", "false"],
      ["/b", "true"],
      ["/a", "false"],
      ["/b", "true"],
    ],
  );
  expect(headers).toEqual(["", "", '"/a"', '"/b"']);
  for (const q of queries) {
    for (const flag of [
      "includeImports",
      "expandSecretReferences",
      "viewSecretValue",
    ])
      expect(q.get(flag)).toBe("true");
    expect(q.get("includePersonalOverrides")).toBe("false");
  }
});

test.each([false, true])(
  "14 rejects keys shared across folders, including recursive descendants (%s)",
  async (recursive) => {
    multi = true;
    duplicate = !recursive;
    recursiveDuplicate = recursive;
    const c = new Client(500);
    const error = await c
      .secrets({ ...identity(), secretPaths: ["/a", "/b/**"] })
      .catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("identity global");
    for (const text of recursive ? ["B", "/b", "/b/c"] : ["OWN", "/a", "/b/c"])
      expect(error.message).toContain(text);
    for (const value of [
      secret,
      "child-sensitive-value",
      identity().clientSecret,
    ])
      expect(error.message).not.toContain(value);
    expect(error.message).not.toContain("--identity");
  },
);

test("doctor names every successful and failed folder", async () => {
  const c = new Client();
  const item = { ...identity(), secretPaths: ["/a", "/b/**"] };
  const ok = await doctor([item], c, true);
  expect(ok.stdout).toContain("folder /a: list OK");
  expect(ok.stdout).toContain("folder /b/**: list OK");
  status = 403;
  const failed = await doctor([item], c, true);
  expect(failed.exitCode).toBe(1);
  for (const path of item.secretPaths)
    expect(failed.stdout).toContain(`folder ${path}: list failed`);
  expect(failed.stdout).not.toContain(item.clientSecret);
});

test.each([false, true])(
  "folder conflicts precede the key filter (%s)",
  async (recursive) => {
    multi = true;
    duplicate = !recursive;
    recursiveDuplicate = recursive;
    await expect(
      new Client(500).secrets({
        ...identity(),
        secretPaths: ["/a", "/b/**"],
        keys: ["MISSING"],
      }),
    ).rejects.toThrow(/occurs in folders/);
  },
);

test("recursive conflict metadata cannot echo a secret value", async () => {
  multi = recursiveDuplicate = metadataLeak = true;
  const error = await new Client(500)
    .secrets({ ...identity(), secretPaths: ["/a", "/b/**"] })
    .catch((e) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).not.toContain("child-sensitive-value");
  expect(error.message).not.toContain(identity().clientSecret);
});

test("doctor masks every line with values from a conflicting folder response", async () => {
  const value = "fixture-sensitive-value";
  const otherValue = "fixture-secondary-value";
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    if (req.url?.includes("/login")) {
      res.end(
        JSON.stringify({ accessToken: "fixture-access-token", expiresIn: 100 }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        secrets: [
          { secretKey: "KEY", secretValue: value, secretPath: `/${value}/a` },
          {
            secretKey: "KEY",
            secretValue: otherValue,
            secretPath: `/${value}/b`,
          },
        ],
      }),
    );
  });
  const item = { ...identity(value), secretPaths: [`/${value}/**`] };
  const report = await doctor([item], new Client(), true);
  expect(report.exitCode).toBe(1);
  expect(report.stdout).toMatch(/folder .*infisical.*: list failed:/);
  expect(report.stdout).toContain("occurs in folders");
  for (const secret of [
    value,
    otherValue,
    item.clientSecret,
    "fixture-access-token",
  ])
    expect(report.stdout).not.toContain(secret);
});

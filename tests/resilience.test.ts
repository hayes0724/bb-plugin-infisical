import { expect, test } from "vitest";
import { Client, maskFor, run } from "../src/engine";
import { createServer } from "node:http";
const base = {
  name: "test",
  siteUrl: "http://localhost",
  scope: { kind: "global" as const },
  clientId: "id",
  clientSecret: "fixture-client-secret",
  clientSecretExpiresAt: "2030-01-01",
  infisicalProjectId: "p",
  environment: "prod",
  secretPaths: ["/"],
  readable: true,
  autoInject: false,
  gitMappings: [],
};
test("token refreshes at 80%, 401 retries only once, network timeout has no body", async () => {
  let logins = 0;
  let unauthorized = false;
  let hang = false;
  const s = createServer((req, res) => {
    if (hang) return;
    if (req.url?.includes("/login")) {
      logins++;
      res.end(
        JSON.stringify({
          accessToken: "private-access-token",
          expiresIn: 1,
        }),
      );
      return;
    }
    res.writeHead(unauthorized ? 401 : 200);
    res.end(JSON.stringify({ secrets: [] }));
  });
  // Outlive the client's pooled connection: Node's 5 s default races it (ECONNRESET).
  s.keepAliveTimeout = 60_000;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  try {
    const i = { ...base, siteUrl: `http://127.0.0.1:${(s.address() as any).port}` };
    // Generous per-request limit: only the hang case below should time out.
    const c = new Client(2000);
    await c.secrets(i);
    await new Promise((r) => setTimeout(r, 850));
    await c.secrets(i);
    expect(logins).toBe(2);
    unauthorized = true;
    await expect(c.secrets(i)).rejects.toThrow(/identity test/);
    expect(logins).toBe(3);
    hang = true;
    await expect(c.secrets(i)).rejects.toThrow(/unreachable/);
  } finally {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});
test("large output masks before clipping, includes truncation marker and stays below CLI limit", async () => {
  const value = "very-sensitive-fixture";
  const r = await run(
    [
      process.execPath,
      "-e",
      `process.stdout.write(${JSON.stringify(value)}+'x'.repeat(9*1024*1024)+${JSON.stringify(value)})`,
    ],
    process.env,
    { timeout: 30_000, mask: maskFor({ KEY: value }) },
  );
  expect(r.stdout).toContain("truncated");
  expect(r.stdout).not.toContain(value);
  expect(Buffer.byteLength(r.stdout + r.stderr)).toBeLessThan(32 * 1024 * 1024);
});
test("masking protects partial variants at retained buffer boundaries", () => {
  const value = "sensitive-boundary-fixture";
  const mask = maskFor({ KEY: value });
  expect(mask.head("prefix " + value.slice(0, 12))).toBe(
    "prefix [infisical:KEY]",
  );
  expect(mask.tail(value.slice(10) + " suffix")).toBe("[infisical:KEY] suffix");
});

test("masker is reused for an unchanged secret set and rebuilt after change", () => {
  const client = new Client();
  const i = base;
  const rows = [{ identity: i, secrets: { KEY: "fixture-masked-value" } }];
  expect(client.mask(rows)).toBe(client.mask(rows));
  expect(
    client.mask([{ identity: i, secrets: { KEY: "changed-value" } }]),
  ).not.toBe(client.mask(rows));
});

test("body timeouts report unreachable without exposing a partial response", async () => {
  const s = createServer((req, res) => {
    if (req.url?.includes("/login"))
      return res.end(
        JSON.stringify({ accessToken: "private-access-token", expiresIn: 100 }),
      );
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"secrets":["fixture-sensitive-partial');
  });
  // Outlive the client's pooled connection: Node's 5 s default races it (ECONNRESET).
  s.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  try {
    await expect(
      new Client(40).secrets({
        ...base,
        siteUrl: `http://127.0.0.1:${(s.address() as any).port}`,
      }),
    ).rejects.toThrow(/identity test.*unreachable/);
  } finally {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

test("clear discards an in-flight login before identity replacement", async () => {
  let logins = 0;
  let release: (() => void) | undefined;
  const s = createServer((req, res) => {
    if (req.url?.includes("/login")) {
      logins++;
      const reply = () =>
        res.end(
          JSON.stringify({ accessToken: `token-${logins}`, expiresIn: 100 }),
        );
      if (logins === 1) release = reply;
      else reply();
    } else res.end(JSON.stringify({ secrets: [] }));
  });
  // Outlive the client's pooled connection: Node's 5 s default races it (ECONNRESET).
  s.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  try {
    const c = new Client();
    const i = { ...base, siteUrl: `http://127.0.0.1:${(s.address() as any).port}` };
    const first = c.secrets(i);
    while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
    c.clear(i.name);
    const second = c.secrets({
      ...i,
      clientSecret: "replacement-client-secret",
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    release();
    await Promise.all([first, second]);
    expect(logins).toBe(2);
  } finally {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

test("timeout escalates to SIGKILL for a descendant ignoring SIGTERM", async () => {
  // sh starts in milliseconds; node took longer than the timeout on a loaded box,
  // so the pid line was missing. The descendant prints its pid only after it
  // ignores SIGTERM, so a printed pid always exercises the SIGKILL escalation.
  // It then releases stdout so run() returns once the parent dies, as with
  // stdio: "ignore" before; only SIGKILL escalation can end it afterwards.
  // Single-quoted so the descendant, not the parent, expands $$.
  const descendant = `trap "" TERM; echo $$; exec >/dev/null 2>&1; while :; do sleep 1; done`;
  const result = await run(
    ["/bin/sh", "-c", `/bin/sh -c '${descendant}' & while :; do sleep 1; done`],
    process.env,
    { timeout: 500, grace: 30, mask: maskFor({}) },
  );
  expect(result.exitCode).toBe(124);
  const pid = Number(result.stdout.trim());
  expect(pid).toBeGreaterThan(0);
  for (let n = 0; n < 100; n++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error("Descendant survived process-group termination");
});

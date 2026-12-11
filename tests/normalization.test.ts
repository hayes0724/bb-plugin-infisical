import { afterEach, expect, test, vi } from "vitest";
import {
  Client,
  merge,
  getValue,
  credential,
  maskFor,
  autoEntries,
  envName,
  validKey,
  type Identity,
} from "../src/engine";
const identity: Identity = {
  name: "fixture",
  siteUrl: "https://fixture.invalid",
  scope: { kind: "global" },
  clientId: "client",
  clientSecret: "fixture-client-secret",
  clientSecretExpiresAt: null,
  infisicalProjectId: "project",
  environment: "prod",
  secretPaths: ["/"],
  readable: true,
  autoInject: true,
  gitMappings: [],
};
afterEach(() => vi.unstubAllGlobals());
const value = "sensitive-fixture-value";
function client(folders: Record<string, [string, string][]>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.includes("/login")
              ? { accessToken: "fixture-access-token", expiresIn: 300 }
              : {
                  secrets: (
                    folders[new URL(url).searchParams.get("secretPath")!] ?? []
                  ).map(([secretKey, secretValue]) => ({
                    secretKey,
                    secretValue,
                  })),
                },
          ),
          { headers: { "content-type": "application/json" } },
        ),
    ),
  );
  return new Client();
}
test("converts all examples and digits, protects converted names and rejects underscore-only names", () => {
  expect(
    ["github-deploy-pat", "plane", "gitea.url", "2fa-token"].map(envName),
  ).toEqual(["GITHUB_DEPLOY_PAT", "PLANE", "GITEA_URL", "_2FA_TOKEN"]);
  for (const key of [
    "path",
    "node-options",
    "ld.preload",
    "dyld-lib",
    "---",
    "",
  ])
    expect(validKey(key)).toBe(false);
  expect(validKey("github-deploy-pat")).toBe(true);
});
test("merge converts names, get accepts either spelling and project overrides converted global name", () => {
  const global = { identity, secrets: { "github-deploy-pat": value } };
  const m = merge([global]);
  expect(m.values).toEqual({ GITHUB_DEPLOY_PAT: value });
  for (const name of ["github-deploy-pat", "GITHUB_DEPLOY_PAT"])
    expect(getValue(m, name)).toBe(value);
  expect(
    merge([
      global,
      {
        identity: {
          ...identity,
          name: "project",
          scope: { kind: "project", projectId: "p" },
        },
        secrets: { GITHUB_DEPLOY_PAT: "project-value" },
      },
    ]).values.GITHUB_DEPLOY_PAT,
  ).toBe("project-value");
});
test("within one row and same-scope identities collision names both originals and identities", () => {
  expect(() =>
    merge([
      {
        identity,
        secrets: { "github-deploy-pat": value, GITHUB_DEPLOY_PAT: "other" },
      },
    ]),
  ).toThrow(/github-deploy-pat.*GITHUB_DEPLOY_PAT/);
  expect(() =>
    merge([
      { identity, secrets: { "gitea.url": value } },
      {
        identity: { ...identity, name: "second" },
        secrets: { GITEA_URL: "other" },
      },
    ]),
  ).toThrow(/gitea.url.*fixture.*GITEA_URL.*second/);
});
test("converted collision inside a fetched folder fails before filtering", async () => {
  const c = client({
    "/": [
      ["github-deploy-pat", value],
      ["GITHUB_DEPLOY_PAT", "other-value"],
    ],
  });
  await expect(c.secrets({ ...identity, keys: ["unrelated"] })).rejects.toThrow(
    /github-deploy-pat.*GITHUB_DEPLOY_PAT/,
  );
});
test("converted collision across fetched folders reports both originals and folders", async () => {
  const c = client({
    "/a": [["gitea.url", value]],
    "/b": [["GITEA_URL", "other-value"]],
  });
  await expect(
    c.secrets({ ...identity, secretPaths: ["/a", "/b"] }),
  ).rejects.toThrow(/gitea.url.*GITEA_URL.*\/a.*\/b/);
});
for (const name of ["github-deploy-pat", "GITHUB_DEPLOY_PAT"])
  test(`filter and git mapping accept ${name}`, async () => {
    const c = client({
      "/": [
        ["github-deploy-pat", value],
        ["plane", "other-value"],
      ],
    });
    const i = {
      ...identity,
      keys: [name],
      gitMappings: [{ match: "git.example/owner", key: name, username: "git" }],
    };
    const secrets = await c.secrets(i);
    expect(Object.keys(secrets)).toEqual(["github-deploy-pat"]);
    expect(
      credential([{ identity: i, secrets }], "git.example", "owner/repo"),
    ).toContain(`password=${value}`);
  });
test("mask labels and auto-injected names are converted; protected names warn", async () => {
  expect(maskFor({ "github-deploy-pat": value })(value)).toBe(
    "[infisical:GITHUB_DEPLOY_PAT]",
  );
  expect(
    await autoEntries(
      [identity],
      { secrets: async () => ({ plane: value, "gitea.url": "url-value" }) },
      "t",
    ),
  ).toEqual([
    { name: "PLANE", value, reason: "Infisical opt-in identity" },
    {
      name: "GITEA_URL",
      value: "url-value",
      reason: "Infisical opt-in identity",
    },
  ]);
  const m = merge([
    { identity, secrets: { "node-options": value, "---": "other" } },
  ]);
  expect(m.values).toEqual({});
  expect(m.warnings.join()).toContain("node-options");
});

test("Never expiry does not call a rejected sign-in expired", async () => {
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 401 }));
  await expect(
    new Client().secrets(identity),
  ).rejects.toThrow(/could not sign in \(401\);/);
});

test("folder-read discovery uses the project tree route and returns only environment/folder metadata", async () => {
  const fetcher = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes("/login")
            ? { accessToken: "fixture-access-token", expiresIn: 300 }
            : {
                prod: {
                  slug: "prod",
                  name: "Production",
                  folders: [{ path: "/" }, { path: "/apis" }],
                },
                dev: {
                  slug: "dev",
                  name: "Development",
                  folders: [{ path: "/test" }],
                },
              },
        ),
      ),
  );
  vi.stubGlobal("fetch", fetcher);
  expect(
    await new Client().discover(identity),
  ).toEqual([
    { slug: "prod", name: "Production", folders: ["/", "/apis"] },
    { slug: "dev", name: "Development", folders: ["/test"] },
  ]);
  expect(fetcher.mock.calls[1][0]).toContain(
    "/api/v1/projects/project/environment-folder-tree",
  );
});

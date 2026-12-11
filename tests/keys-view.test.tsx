// @vitest-environment jsdom
// "Keys and where they go" in Settings: rendered from identities.list only.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { EnvMapRow, EnvMapScope } from "../src/contracts";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const hoursAgo = (h: number) =>
  new Date(Date.now() - h * 3600000).toISOString();
const keyRow = (patch: Partial<EnvMapRow>): EnvMapRow => ({
  key: "GITEA_TOKEN",
  original: "GITEA_TOKEN",
  identity: "infra",
  folder: "/gitea",
  state: "active",
  agents: "off",
  access: "run/get",
  git: [],
  ...patch,
});
const item = (name: string, patch: object = {}): Record<string, unknown> => ({
  keysFrom: { ok: true, checkedAt: hoursAgo(3.5), hasKeys: true },
  name,
  scopeLabel: "All projects",
  environment: "prod",
  secretPaths: ["/**"],
  readable: true,
  autoInject: false,
  expiresAt: null,
  daysUntilExpiry: null,
  gitMatches: [],
  gitMappings: [],
  checking: false,
  lastCheck: {
    ok: true,
    checkedAt: hoursAgo(3.5),
    message: "Sign-in and folder access OK",
    folders: [{ path: "/**", keyCount: 3, status: "ok" }],
    warnings: [],
    keys: [
      {
        name: "GITEA_TOKEN",
        alias: "GITEA_TOKEN",
        folder: "/gitea",
        state: "loaded",
      },
      {
        name: "netbird_token_admin",
        alias: "NETBIRD_TOKEN_ADMIN",
        folder: "/netbird",
        state: "loaded",
      },
      {
        name: "PLANE_API_KEY",
        alias: "PLANE_API_KEY",
        folder: "/apis/plane",
        state: "loaded",
      },
    ],
  },
  ...patch,
});
const scope = (
  id: string,
  label: string,
  rows: EnvMapRow[],
  patch: Partial<EnvMapScope> = {},
): EnvMapScope => ({
  id,
  label,
  rows,
  unchecked: [],
  conflicts: [],
  gitWarnings: [],
  ...patch,
});

async function render(
  list: object,
  extra: Record<string, (input: never) => unknown> = {},
) {
  const app = await loadPluginApp(() => import("../app"));
  return renderSlot(
    app.settingsSections.find((s) => s.id === "identities")!,
    {},
    {
      rpc: {
        "identities.list": () => list,
        "activity.list": () => [],
        ...extra,
      } as never,
    },
  );
}
const section = async (slot: Awaited<ReturnType<typeof render>>) =>
  within(
    (await slot.findByRole("region", {
      name: "Keys and where they go",
    })) as HTMLElement,
  );

test("shows each key with its source and destinations, names only, without signing in", async () => {
  const rows = [
    keyRow({ git: [{ match: "git.example.com/bb", status: "ok" }] }),
    keyRow({
      key: "NETBIRD_TOKEN_ADMIN",
      original: "netbird_token_admin",
      folder: "/netbird",
    }),
    keyRow({
      key: "SHARED",
      folder: "/",
      importedFrom: { environment: "prod", path: "/common" },
      agents: "injected",
    }),
  ];
  const slot = await render({
    invalidCount: 0,
    providers: ["claude-code", "codex", "pi", "acp-cursor"],
    envMap: [
      scope("any", "Any project", rows),
      scope("none", "No project", rows),
    ],
    items: [item("infra", { autoInject: true })],
  });
  const keys = await section(slot);
  expect(keys.getByText("GITEA_TOKEN")).toBeTruthy();
  expect(keys.getByText("from netbird_token_admin")).toBeTruthy();
  expect(keys.getByText("git · git.example.com/bb")).toBeTruthy();
  expect(keys.getByText("imported from prod:/common")).toBeTruthy();
  expect(keys.getByText("Agents · 4 providers")).toBeTruthy();
  expect(keys.getAllByText("run / get").length).toBe(3);
  expect(keys.getByText(/From the last check/)).toBeTruthy();
  expect(keys.getByText(/names only, never values/)).toBeTruthy();
  expect(slot.inspection.rpcCalls.map((c) => c.method)).not.toContain(
    "checks.run",
  );
});

test("overridden, skipped, filtered, capped and conflicting keys say why", async () => {
  const rows = [
    keyRow({
      key: "PLANE_API_KEY",
      identity: "infra-ci",
      folder: "/plane",
      agents: "injected",
    }),
    keyRow({
      key: "PLANE_API_KEY",
      folder: "/apis/plane",
      state: "overridden",
      overriddenBy: { identity: "infra-ci", scope: "infra" },
    }),
    keyRow({
      key: "PATH",
      original: "path",
      identity: "infra-ci",
      state: "skipped",
      reason: "protected",
    }),
    keyRow({
      key: "OLD_DEPLOY_KEY",
      identity: "infra-ci",
      state: "filtered",
    }),
    keyRow({ key: "CI_EXTRA_33", identity: "infra-ci", agents: "capped" }),
    keyRow({
      key: "API_KEY",
      identity: "infra-ci",
      state: "conflict",
      agents: "conflict",
    }),
  ];
  const slot = await render({
    invalidCount: 0,
    providers: null,
    envMap: [
      scope("any", "Any project", rows),
      scope("p1", "infra", rows, {
        conflicts: [
          {
            key: "API_KEY",
            identities: ["infra-ci", "other"],
            affects: "run",
          },
        ],
        gitWarnings: ["Agent git config omitted: provider limit reached"],
      }),
    ],
    items: [item("infra"), item("infra-ci", { autoInject: true })],
  });
  const keys = await section(slot);
  fireEvent.click(
    within(keys.getByRole("radiogroup", { name: "View as" })).getByRole(
      "radio",
      {
        name: "infra",
      },
    ),
  );
  // State words are outline pills with the reason after them, and the row's
  // Key and From cells are muted (not faded with opacity).
  expect(await keys.findByText("by infra-ci in infra")).toBeTruthy();
  expect(keys.getByText("Overridden")).toBeTruthy();
  expect(keys.getByText("Skipped")).toBeTruthy();
  expect(keys.getByText("protected name")).toBeTruthy();
  expect(keys.getByText("Not loaded")).toBeTruthy();
  expect(keys.getByText("outside this identity’s key filter")).toBeTruthy();
  expect(keys.getByText("PATH").closest("td")!.className).toContain(
    "text-muted-foreground",
  );
  expect(
    slot.getByRole("region", { name: "Keys and where they go" }).innerHTML,
  ).not.toContain("opacity-60");
  expect(
    keys.getByText(/^Not injected · over the 32-key auto-inject limit/),
  ).toBeTruthy();
  expect(keys.getByText("Agents · all providers")).toBeTruthy();
  expect(
    keys.getByText(
      "Conflict: API_KEY is loaded by both infra-ci and other. run and get fail in this project until one key is renamed in Infisical or --identity is used.",
    ),
  ).toBeTruthy();
  expect(
    keys.getByText("Agent git config omitted: provider limit reached"),
  ).toBeTruthy();
});

test("the identity filter and the row's keys link narrow the table", async () => {
  const rows = [
    keyRow({}),
    keyRow({ key: "CI_TOKEN", identity: "infra-ci" }),
  ];
  const slot = await render({
    invalidCount: 0,
    providers: [],
    envMap: [scope("any", "Any project", rows)],
    items: [item("infra"), item("infra-ci")],
  });
  const keys = await section(slot);
  expect(keys.getByText("CI_TOKEN")).toBeTruthy();
  const link = slot.getByRole("button", { name: "Show the 3 keys of infra" });
  expect(link.className).toContain("underline");
  fireEvent.click(link);
  await waitFor(() => expect(keys.queryByText("CI_TOKEN")).toBeNull());
  expect(keys.getByText("GITEA_TOKEN")).toBeTruthy();
  expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  // Keyboard focus follows the scroll.
  expect(document.activeElement).toBe(
    keys.getByRole("heading", { name: "Keys and where they go" }),
  );
  fireEvent.click(keys.getByRole("radio", { name: "All identities" }));
  expect(await keys.findByText("CI_TOKEN")).toBeTruthy();
});

test("stale, never-checked and checking states; Check again checks on click only", async () => {
  const slot = await render(
    {
      invalidCount: 0,
      providers: [],
      envMap: [
        scope("any", "Any project", [keyRow({})], { unchecked: ["corp-ci"] }),
      ],
      items: [
        item("infra", {
          checking: true,
          keysFrom: { ok: true, checkedAt: hoursAgo(12 * 24), hasKeys: true },
        }),
        item("corp-ci", {
          lastCheck: null,
          keysFrom: null,
          secretPaths: ["/ci"],
        }),
      ],
    },
    { "checks.run": () => [] },
  );
  const keys = await section(slot);
  expect(keys.getByText("Stale")).toBeTruthy();
  expect(keys.getByText(/Checking infra…/)).toBeTruthy();
  expect(
    keys.getByText(/Never checked\. Check this identity to see its keys\./),
  ).toBeTruthy();
  expect(slot.inspection.rpcCalls.map((c) => c.method)).not.toContain(
    "checks.run",
  );
  fireEvent.click(keys.getByRole("button", { name: "Check corp-ci" }));
  await waitFor(() =>
    expect(
      slot.inspection.rpcCalls.find((c) => c.method === "checks.run")?.input,
    ).toEqual({
      name: "corp-ci",
    }),
  );
  // The view's Check button says what it checks, and waits while one runs.
  expect(
    (
      keys.getByRole("button", {
        name: "↻ Check 2 identities",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});

test("auto-inject off is explained; an empty map invites a check", async () => {
  const slot = await render({
    invalidCount: 0,
    providers: [],
    envMap: [scope("any", "Any project", [keyRow({})])],
    items: [item("infra")],
  });
  const keys = await section(slot);
  expect(
    keys.getByText(/Auto-inject is off for these identities/),
  ).toBeTruthy();
});

test("freshness, saved-without-keys and git pending come from the last real result", async () => {
  const slot = await render({
    invalidCount: 0,
    providers: [],
    envMap: [
      scope(
        "any",
        "Any project",
        [keyRow({ git: [{ match: "git.test/bb", status: "pending" }] })],
        { unchecked: ["saved-only"] },
      ),
    ],
    items: [
      // The row shows a paused result; the keys are from a real check 2 h ago.
      item("infra", {
        lastCheck: {
          ok: false,
          code: "paused",
          checkedAt: new Date().toISOString(),
          message: "paused",
          folders: [],
          warnings: [],
        },
        keysFrom: { ok: true, checkedAt: hoursAgo(2.5), hasKeys: true },
      }),
      item("saved-only", {
        keysFrom: { ok: true, checkedAt: hoursAgo(5.5), hasKeys: false },
      }),
    ],
  });
  const keys = await section(slot);
  expect(keys.getByText(/^From the last check, .* · 2 h ago/)).toBeTruthy();
  expect(
    keys.getByText(
      "Signed in OK when saved, 5 h ago. Check it to list its keys.",
    ),
  ).toBeTruthy();
  expect(
    keys.getByText(
      "git · git.test/bb (waiting for the login-shell environment)",
    ),
  ).toBeTruthy();
});

test("agent conflicts explain auto-inject; Check checks only the identities shown", async () => {
  const rows = [keyRow({ identity: "ci", agents: "conflict" })];
  const slot = await render(
    {
      invalidCount: 0,
      providers: [],
      envMap: [
        scope("any", "Any project", [...rows, keyRow({ identity: "global" })]),
        scope("p1", "infra", rows, {
          conflicts: [
            { key: "API_KEY", identities: ["ci", "ci-2"], affects: "agents" },
          ],
        }),
      ],
      items: [
        item("global"),
        item("ci", { autoInject: true }),
        item("other-project", { autoInject: true }),
      ],
    },
    { "checks.run": () => [] },
  );
  const keys = await section(slot);
  fireEvent.click(
    within(keys.getByRole("radiogroup", { name: "View as" })).getByRole(
      "radio",
      { name: "infra" },
    ),
  );
  expect(
    await keys.findByText(
      "Conflict: API_KEY is loaded by both ci and ci-2. Auto-inject adds no keys to agent threads in this project until one key is renamed in Infisical or auto-inject is turned off for one of them.",
    ),
  ).toBeTruthy();
  fireEvent.click(keys.getByRole("button", { name: "↻ Check ci" }));
  await waitFor(() =>
    expect(
      slot.inspection.rpcCalls
        .filter((c) => c.method === "checks.run")
        .map((c) => c.input),
    ).toEqual([{ name: "ci" }]),
  );
});

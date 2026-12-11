// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Identity } from "../src/identity-rules";
beforeEach(() =>
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  ),
);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const defaults: Identity = {
  name: "personal",
  siteUrl: "https://infisical.example.test",
  scope: { kind: "global" },
  clientId: "client",
  clientSecret: "must-ignore-payload-secret",
  clientSecretExpiresAt: null,
  infisicalProjectId: "project",
  environment: "prod",
  secretPaths: ["/a", "/b/**"],
  readable: true,
  autoInject: false,
  gitMappings: [],
};
async function render(action = "add", patch: Partial<Identity> = {}) {
  const app = await loadPluginApp(() => import("../app"));
  const submit = vi.fn(async (_value: unknown) => {}),
    cancel = vi.fn(async () => {}),
    events: string[] = [];
  const slot = renderSlot(
    app.pendingInteractions[0],
    {
      interaction: {
        id: "f",
        threadId: "t",
        title: "Identity",
        createdAt: 0,
        expiresAt: null,
        payload: JSON.parse(
          JSON.stringify({
            action,
            defaults: { ...defaults, ...patch },
            projects: [],
            existingNames: [],
          }),
        ),
      },
      submit,
      cancel,
    },
    {
      rpc: {
        "identity.check": () => {
          events.push("check");
          return {
            ok: true,
            checkedAt: new Date().toISOString(),
            message: "OK",
            folders: [
              { path: "/a", keyCount: 1, status: "ok", keyNames: ["KEY"] },
            ],
            warnings: [],
          };
        },
      },
    },
  );
  submit.mockImplementation(async () => {
    events.push("submit");
  });
  return { slot, submit, cancel, events };
}
test("blank secret on Edit and Never default; secret payload is ignored", async () => {
  const { slot } = await render("update");
  expect((slot.getByLabelText("Client Secret") as HTMLInputElement).value).toBe(
    "",
  );
  expect(slot.getByPlaceholderText("Stored. Leave empty to keep")).toBeTruthy();
  expect(
    (slot.getByLabelText("Identity name") as HTMLInputElement).readOnly,
  ).toBe(true);
  expect(
    slot.getByRole("radio", { name: "Never" }).getAttribute("data-state"),
  ).toBe("on");
});
test("invalid name and secret are explained, focus moves to first invalid field", async () => {
  const { slot, submit } = await render("add", { name: "INVALID" });
  fireEvent.click(slot.getByRole("button", { name: "Save identity" }));
  expect(
    await slot.findByText("Use lowercase letters, digits and dashes only."),
  ).toBeTruthy();
  expect(document.activeElement).toBe(slot.getByLabelText("Identity name"));
  expect(submit).not.toHaveBeenCalled();
});
test("readable off clears and disables auto-inject", async () => {
  const { slot } = await render("update", { autoInject: true });
  fireEvent.click(slot.getByRole("switch", { name: "Agents can read values" }));
  const auto = slot.getByRole("switch", {
    name: "Add to every agent session automatically",
  }) as HTMLButtonElement;
  expect(auto.disabled).toBe(true);
  expect(auto.getAttribute("aria-checked")).toBe("false");
});
test("Enter never submits, Ctrl+Enter checks then submits blank Edit secret", async () => {
  const { slot, submit, events } = await render("update");
  fireEvent.keyDown(slot.getByLabelText("Client ID"), { key: "Enter" });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.keyDown(slot.getByLabelText("Client ID"), {
    key: "Enter",
    ctrlKey: true,
  });
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(events).toEqual(["check", "submit"]);
  expect(submit.mock.calls[0]).toEqual([
    expect.objectContaining({
      clientSecret: "",
      clientSecretExpiresAt: null,
      secretPaths: ["/a", "/b/**"],
    }),
  ]);
});
test("folders, keys and mapping rows serialize without JSON input", async () => {
  const { slot, submit } = await render("update");
  fireEvent.click(slot.getAllByRole("switch", { name: "and subfolders" })[0]);
  fireEvent.click(slot.getByRole("button", { name: "+ Add mapping" }));
  fireEvent.change(slot.getByLabelText("match 1"), {
    target: { value: "github.com/owner" },
  });
  fireEvent.change(slot.getByLabelText("key 1"), { target: { value: "KEY" } });
  fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]).toEqual([
    expect.objectContaining({
      secretPaths: ["/a/**", "/b/**"],
      gitMappings: [
        { match: "github.com/owner", key: "KEY", username: "x-access-token" },
      ],
    }),
  ]);
});
test("test result reused until fields change; then Save checks again", async () => {
  const { slot, submit, events } = await render("update");
  fireEvent.click(slot.getByRole("button", { name: "Test connection" }));
  await slot.findByText("OK");
  fireEvent.change(slot.getByLabelText("Environment slug"), {
    target: { value: "dev" },
  });
  fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(events).toEqual(["check", "check", "submit"]);
});
test("remove focuses Cancel and submits confirm only", async () => {
  const { slot, submit } = await render("remove");
  expect(document.activeElement).toBe(
    slot.getByRole("button", { name: "Cancel" }),
  );
  fireEvent.click(slot.getByRole("button", { name: "Remove personal" }));
  await waitFor(() => expect(submit).toHaveBeenCalledWith({ confirm: true }));
});

test("Settings probes without sign-in, shows empty state and copies Add command", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(
    app.settingsSections.find((section) => section.id === "identities")!,
    {},
    {
      rpc: {
        "identities.list": () => ({
          invalidCount: 0,
          providers: null,
          envMap: [],
          items: [],
        }),
        "status.get": () => ({
          ok: true,
          message: "TLS OK · API v4",
          env: "captured",
          gitWarnings: null,
          sites: [],
          checkedAt: new Date().toISOString(),
        }),
        "activity.list": () => [],
      },
    },
  );
  await slot.findByText(/No identities yet/);
  expect(slot.inspection.rpcCalls.map((r) => r.method)).not.toContain(
    "checks.run",
  );
  fireEvent.click(slot.getByRole("button", { name: "+ Add identity" }));
  fireEvent.click(await slot.findByRole("button", { name: "Copy command" }));
  await slot.findByText("Command copied");
  expect(slot.inspection.experimental_clipboardWrites).toEqual([
    { text: "bb infisical identity add" },
  ]);
});
test("Settings shows invalid records and expiry status without credentials", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(
    app.settingsSections.find((section) => section.id === "identities")!,
    {},
    {
      rpc: {
        "identities.list": () => ({
          invalidCount: 1,
          providers: null,
          envMap: [],
          items: [
            {
              name: "personal",
              scopeLabel: "All projects",
              environment: "prod",
              secretPaths: ["/a"],
              readable: false,
              autoInject: false,
              expiresAt: null,
              daysUntilExpiry: null,
              gitMatches: [],
              lastCheck: null,
              checking: false,
              keysFrom: null,
            },
          ],
        }),
        "status.get": () => ({
          ok: false,
          message: "Unreachable",
          env: "fallback",
          gitWarnings: null,
          sites: [],
          checkedAt: new Date().toISOString(),
        }),
        "activity.list": () => [],
      },
    },
  );
  await slot.findByText("personal");
  expect(slot.getByText("No expiry")).toBeTruthy();
  expect(slot.getByText("Run only")).toBeTruthy();
  expect(slot.getByText(/1 stored identities/)).toBeTruthy();
  expect(slot.getByText("Not checked")).toBeTruthy();
});
test("Add checks a freshly typed secret, and removing a key filter never sends undefined", async () => {
  const { slot, submit } = await render();
  fireEvent.change(slot.getByLabelText("Client Secret"), {
    target: { value: "new-fixture-client-secret" },
  });
  fireEvent.click(slot.getByLabelText("Only these keys"));
  fireEvent.click(slot.getByLabelText("All keys"));
  fireEvent.click(slot.getByRole("button", { name: "Save identity" }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]).toEqual([
    expect.objectContaining({
      clientSecret: "new-fixture-client-secret",
      clientSecretExpiresAt: null,
    }),
  ]);
  expect(submit.mock.calls[0][0]).not.toHaveProperty("keys");
  const draft = slot.inspection.rpcCalls.find(
    (r) => r.method === "identity.check",
  )?.input as { draft: object };
  expect(draft.draft).not.toHaveProperty("keys");
});

test("Settings opens a recent thread then navigates there", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const selected = JSON.parse(
    '{"id":"recent","displayTitle":"Recent work","isArchived":false,"isHidden":false,"updatedAt":10}',
  );
  const slot = renderSlot(
    app.settingsSections.find((section) => section.id === "identities")!,
    {},
    {
      sidebarThreads: { threads: [selected] },
      rpc: {
        "identities.list": () => ({
          invalidCount: 0,
          providers: null,
          envMap: [],
          items: [],
        }),
        "status.get": () => ({
          ok: true,
          message: "Connected",
          env: "captured",
          gitWarnings: null,
          sites: [],
          checkedAt: new Date().toISOString(),
        }),
        "activity.list": () => [],
        "identity.openForm": () => ({ threadId: "recent", busy: false }),
      },
    },
  );
  await slot.findByText(/No identities yet/);
  fireEvent.click(slot.getByRole("button", { name: "+ Add identity" }));
  fireEvent.click(await slot.findByRole("button", { name: "Recent work" }));
  await waitFor(() => expect(slot.inspection.navigateCalls).toHaveLength(1));
  expect(
    slot.inspection.rpcCalls.find((r) => r.method === "identity.openForm")
      ?.input,
  ).toEqual({ action: "add", threadId: "recent" });
});

test("successful connection exposes environment and folder pickers while keeping typed inputs", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(
    app.pendingInteractions[0],
    {
      interaction: {
        id: "discovery",
        threadId: "t",
        title: "Edit",
        createdAt: 0,
        expiresAt: null,
        payload: JSON.parse(
          JSON.stringify({ action: "update", defaults, projects: [] }),
        ),
      },
      submit: async () => {},
      cancel: async () => {},
    },
    {
      rpc: {
        "identity.check": () => ({
          ok: true,
          checkedAt: new Date().toISOString(),
          message: "Discovered",
          folders: [],
          warnings: [],
          discovery: [
            { slug: "prod", name: "Production", folders: ["/a", "/b", "/new"] },
          ],
        }),
      },
    },
  );
  fireEvent.click(slot.getByRole("button", { name: "Test connection" }));
  await slot.findByText("Discovered");
  expect(
    slot.getByRole("combobox", { name: "Choose environment" }),
  ).toBeTruthy();
  expect(slot.getByRole("combobox", { name: "Choose folder 1" })).toBeTruthy();
  expect(slot.getByLabelText("Environment slug")).toBeTruthy();
  expect(slot.getByLabelText("Folder 1")).toBeTruthy();
});

test("status section probes on mount without signing in", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(
    app.settingsSections.find((section) => section.id === "status")!,
    {},
    {
      rpc: {
        "status.get": () => ({
          ok: true,
          message: "TLS OK · API v4",
          env: "captured",
          gitWarnings: null,
          sites: [],
          checkedAt: new Date().toISOString(),
        }),
      },
    },
  );
  await slot.findByText(/Infisical reachable/);
  expect(slot.inspection.rpcCalls.map((call) => call.method)).toEqual([
    "status.get",
  ]);
});

async function renderReviewRow(
  ok: boolean | null,
  expiresAt: string | null = null,
) {
  const app = await loadPluginApp(() => import("../app"));
  return renderSlot(
    app.settingsSections.find((section) => section.id === "identities")!,
    {},
    {
      rpc: {
        "identities.list": () => ({
          invalidCount: 0,
          providers: null,
          envMap: [],
          items: [
            {
              name: "review-fixture",
              scopeLabel: "All projects",
              environment: "prod",
              secretPaths: ["/"],
              readable: false,
              autoInject: false,
              expiresAt,
              daysUntilExpiry: expiresAt ? 1 : null,
              gitMatches: [],
              checking: false,
              keysFrom: null,
              lastCheck:
                ok === null
                  ? null
                  : {
                      ok,
                      checkedAt: new Date(Date.now() - 125000).toISOString(),
                      message: ok ? "OK" : "Folder denied",
                      folders: [],
                      warnings: [],
                    },
            },
          ],
        }),
        "activity.list": () => [],
      },
    },
  );
}
for (const ok of [true, false])
  test(`review: cached ${ok ? "success" : "failure"} shows its own check freshness`, async () => {
    const slot = await renderReviewRow(ok);
    expect(await slot.findByText("checked 2 min ago")).toBeTruthy();
    expect(
      slot.getByText("checked 2 min ago").getAttribute("dateTime"),
    ).toBeTruthy();
  });
test("review: an identity without a check says Not checked yet", async () => {
  const slot = await renderReviewRow(null);
  expect(await slot.findByText("Not checked yet")).toBeTruthy();
});
test("review: expiry displays the same calendar date in Settings and the form", async () => {
  const slot = await renderReviewRow(null, "2030-01-15");
  expect(await slot.findByText("expires 15 Jan 2030")).toBeTruthy();
  slot.lifecycle.unmount();
  const form = await render("update", { clientSecretExpiresAt: "2030-01-15" });
  expect(form.slot.getByText("15 Jan 2030")).toBeTruthy();
});
test("site URL field: validated, and moving an edited identity asks for the secret again", async () => {
  const { slot, submit, events } = await render("update");
  const site = slot.getByLabelText("Infisical site URL") as HTMLInputElement;
  expect(site.value).toBe("https://infisical.example.test");
  fireEvent.change(site, { target: { value: "not a url" } });
  fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
  expect(
    await slot.findByText(
      "Use an http:// or https:// site URL without credentials, query or fragment.",
    ),
  ).toBeTruthy();
  fireEvent.change(site, { target: { value: "https://other.example.test" } });
  fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
  expect(
    await slot.findByText(
      "Enter the Client Secret again to use this identity with a different site URL.",
    ),
  ).toBeTruthy();
  expect(events).toEqual([]);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(slot.getByLabelText("Client Secret"), {
    target: { value: "retyped-client-secret" },
  });
  fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
  expect(submit.mock.calls[0][0]).toMatchObject({
    siteUrl: "https://other.example.test",
  });
});

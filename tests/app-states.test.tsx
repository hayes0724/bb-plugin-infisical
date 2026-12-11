// @vitest-environment jsdom
// Load, progress and backend-unavailable states in Settings and the forms.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Identity } from "../src/identity-rules";
import {
  backendState,
  callFailureMessage,
  formFailureMessage,
  RESTARTED_MESSAGE,
} from "../app/shared/backend";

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// bb 0.50.1 failure shapes, as observed from a running bb.
const notRunning = () =>
  Object.assign(Error('plugin "infisical" is not running (status: starting)'), {
    code: "handler_error",
    status: 503,
  });
const offline = () =>
  Object.assign(Error("Failed to fetch"), { code: "transport_error" });
const crashed = () =>
  Object.assign(Error("boom"), { code: "handler_error", status: 500 });

const okStatus = (patch: object = {}) => ({
  ok: true,
  message: "reachability OK",
  checkedAt: new Date().toISOString(),
  env: "captured",
  gitWarnings: null,
  sites: [],
  ...patch,
});
const row = (name: string, patch: object = {}) => ({
  name,
  scopeLabel: "All projects",
  environment: "prod",
  secretPaths: ["/"],
  readable: true,
  autoInject: false,
  expiresAt: null,
  daysUntilExpiry: null,
  gitMatches: [],
  lastCheck: {
    ok: true,
    checkedAt: new Date(Date.now() - 3.5 * 3600000).toISOString(),
    message: "Sign-in and folder access OK",
    folders: [{ path: "/", keyCount: 6, status: "ok" }],
    warnings: [],
  },
  checking: false,
  keysFrom: null,
  ...patch,
});

async function section(
  id: string,
  rpc: Record<string, (input: never) => unknown>,
) {
  const app = await loadPluginApp(() => import("../app"));
  return renderSlot(
    app.settingsSections.find((s) => s.id === id)!,
    {},
    { rpc: rpc as never },
  );
}

test("backend states follow bb's real codes", () => {
  expect(backendState(notRunning())).toBe("starting");
  expect(backendState(offline())).toBe("reconnecting");
  expect(backendState(crashed())).toBe("failed");
  expect(
    backendState({
      code: "handler_error",
      status: 500,
      message: 'rpc x not started: plugin "infisical" was reloaded or disabled',
    }),
  ).toBe("restarted");
  expect(backendState({ code: "unknown_method", status: 404 })).toBe(
    "mismatch",
  );
  expect(backendState({ code: "invalid_output", status: 500 })).toBe(
    "mismatch",
  );
  expect(backendState(null)).toBeNull();
});

test("status shows each part separately and never runs checks on mount", async () => {
  const slot = await section("status", {
    "status.get": () =>
      okStatus({
        env: "pending",
        gitWarnings: {
          items: ["Codex may strip GIT_CONFIG_KEY_*"],
          checkedAt: new Date().toISOString(),
        },
      }),
  });
  await slot.findByText(/Infisical reachable/);
  expect(slot.getByText(/login-shell env capturing…/)).toBeTruthy();
  expect(slot.getByText(/git config: 1 warning \(as of/)).toBeTruthy();
  expect(slot.getByText("checked just now")).toBeTruthy();
  expect(slot.getByText("Codex may strip GIT_CONFIG_KEY_*")).toBeTruthy();
  expect(slot.inspection.rpcCalls.map((c) => c.method)).toEqual(["status.get"]);
});

test("status waits for a starting plugin, then Retry now loads it", async () => {
  let calls = 0;
  const slot = await section("status", {
    "status.get": () => {
      if (calls++ === 0) throw notRunning();
      return okStatus();
    },
  });
  await slot.findByText(/Infisical plugin is starting…/);
  expect(slot.queryByText(/Couldn’t load/)).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Retry now" }));
  await slot.findByText(/Infisical reachable/);
});

test("status says reconnecting when bb itself is unreachable", async () => {
  const slot = await section("status", {
    "status.get": () => {
      throw offline();
    },
  });
  await slot.findByText(/Reconnecting to bb…/);
});

test("a real status error and a failed probe each offer their own Retry", async () => {
  let calls = 0;
  const slot = await section("status", {
    "status.get": () => {
      calls++;
      if (calls === 1) throw crashed();
      return okStatus({ ok: false, message: "Can't reach Infisical." });
    },
  });
  await slot.findByText("Couldn’t load connection status.");
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await slot.findByText(/Can't reach Infisical\./);
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(calls).toBe(3));
  expect(slot.inspection.rpcCalls.map((c) => c.method)).not.toContain(
    "checks.run",
  );
});

test("rows show their own progress, stale and failure states; only the checking row is disabled", async () => {
  const slot = await section("identities", {
    "identities.list": () => ({
      invalidCount: 0,
      providers: null,
      envMap: [],
      items: [
        row("busy-row", { checking: true }),
        row("stale-row", {
          lastCheck: {
            ...row("x").lastCheck,
            checkedAt: new Date(Date.now() - 3 * 86400000).toISOString(),
          },
        }),
        row("down-row", {
          lastCheck: {
            ok: false,
            code: "unreachable",
            checkedAt: new Date().toISOString(),
            message: "Can't check: Infisical didn't answer within 10 s.",
            folders: [],
            warnings: [],
          },
        }),
        row("locked-row", {
          lastCheck: {
            ok: false,
            code: "locked",
            field: "clientSecret",
            checkedAt: new Date().toISOString(),
            message: "Infisical has temporarily locked this identity.",
            folders: [],
            warnings: [],
          },
        }),
        row("fine-row"),
      ],
    }),
    "activity.list": () => [],
    "checks.run": () => [],
  });
  await slot.findByText("busy-row");
  expect(slot.getByText("Checking…")).toBeTruthy();
  expect(slot.getByText("Stale")).toBeTruthy();
  expect(slot.getByText("Check failed")).toBeTruthy();
  expect(slot.getByText("Locked")).toBeTruthy();
  expect(slot.getByText("OK")).toBeTruthy();
  expect(slot.getAllByText("checked 3 h ago").length).toBeGreaterThan(0);
  const button = (name: string) =>
    slot.getByRole("button", { name: `Check ${name}` }) as HTMLButtonElement;
  expect(button("busy-row").disabled).toBe(true);
  expect(button("fine-row").disabled).toBe(false);
  // Clicking a row no longer signs in.
  fireEvent.click(slot.getByText("fine-row"));
  expect(slot.inspection.rpcCalls.map((c) => c.method)).not.toContain(
    "checks.run",
  );
  fireEvent.click(button("fine-row"));
  await waitFor(() =>
    expect(
      slot.inspection.rpcCalls.find((c) => c.method === "checks.run")?.input,
    ).toEqual({ name: "fine-row" }),
  );
});

test("a starting plugin keeps Settings waiting; recent use errors offer Retry", async () => {
  let activityCalls = 0;
  const slot = await section("identities", {
    "identities.list": () => {
      throw notRunning();
    },
    "activity.list": () => {
      activityCalls++;
      throw crashed();
    },
  });
  // Only Status counts down; Identities waits quietly.
  await slot.findByText("Waiting for the Infisical plugin to start…");
  expect(slot.queryByText(/retrying in/)).toBeNull();
  expect(slot.queryByRole("button", { name: "Retry now" })).toBeNull();
  expect(slot.queryByText("Couldn’t load identities")).toBeNull();
  await slot.findByText("Couldn’t load recent use.");
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(activityCalls).toBe(2));
});

test("identities load even when recent use is still loading", async () => {
  const slot = await section("identities", {
    "identities.list": () => ({
      invalidCount: 0,
      providers: null,
      envMap: [],
      items: [row("only-row")],
    }),
    "activity.list": () => new Promise(() => {}),
  });
  await slot.findByText("only-row");
  expect(slot.getByText("Loading recent use…").className).toContain(
    "text-muted-foreground",
  );
});

const defaults: Identity = {
  name: "personal",
  siteUrl: "https://infisical.example.test",
  scope: { kind: "global" },
  clientId: "client",
  clientSecret: "",
  clientSecretExpiresAt: null,
  infisicalProjectId: "project",
  environment: "prod",
  secretPaths: ["/a"],
  readable: true,
  autoInject: false,
  gitMappings: [],
};
async function form(
  check: () => unknown,
  action: "update" | "remove" = "update",
  submit = vi.fn(async (_value: unknown) => {}),
) {
  const app = await loadPluginApp(() => import("../app"));
  const cancel = vi.fn(async () => {});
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
          JSON.stringify({ action, defaults, projects: [], existingNames: [] }),
        ),
      },
      submit,
      cancel,
    },
    { rpc: { "identity.check": check } as never },
  );
  return { slot, submit, cancel };
}
const passing = () => ({
  ok: true,
  checkedAt: new Date().toISOString(),
  message: "Sign-in and folder access OK",
  folders: [],
  warnings: [],
});

test("Save skips discovery; Test connection asks for it", async () => {
  const { slot, submit } = await form(passing);
  fireEvent.click(slot.getByRole("button", { name: "Test connection" }));
  await slot.findByText("Sign-in and folder access OK");
  fireEvent.change(slot.getByLabelText("Environment slug"), {
    target: { value: "dev" },
  });
  fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const inputs = slot.inspection.rpcCalls
    .filter((c) => c.method === "identity.check")
    .map((c) => (c.input as { discover?: boolean }).discover);
  expect(inputs).toEqual([true, false]);
});

test("a slow check says so after 5 s and Cancel stays available", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { slot, cancel } = await form(() => new Promise(() => {}));
  fireEvent.click(slot.getByRole("button", { name: "Test connection" }));
  await slot.findByText("Checking sign-in and folders…");
  const cancelButton = slot.getByRole("button", {
    name: "Cancel",
  }) as HTMLButtonElement;
  expect(cancelButton.disabled).toBe(false);
  await act(async () => {
    vi.advanceTimersByTime(5000);
  });
  await slot.findByText("Still checking… Infisical can take up to 10 s.");
  fireEvent.click(cancelButton);
  expect(cancel).toHaveBeenCalledOnce();
});

test("an unreachable Infisical reads as Check failed, not a field error", async () => {
  const { slot } = await form(() => ({
    ok: false,
    code: "unreachable",
    checkedAt: new Date().toISOString(),
    message: "Can't check: Infisical didn't answer within 10 s.",
    folders: [],
    warnings: [],
  }));
  fireEvent.click(slot.getByRole("button", { name: "Test connection" }));
  // Shown in the footer status and the result alert, with no prefix.
  expect(
    await slot.findAllByText(
      "Can't check: Infisical didn't answer within 10 s.",
    ),
  ).not.toHaveLength(0);
  expect(slot.queryByText(/^Check failed: /)).toBeNull();
  expect(slot.queryAllByRole("alert", { name: /Folder/ })).toHaveLength(0);
});

test("forms explain a restarted plugin", async () => {
  const { slot } = await form(() => {
    throw notRunning();
  });
  fireEvent.click(slot.getByRole("button", { name: "Test connection" }));
  await slot.findByText(RESTARTED_MESSAGE);
  const removal = await form(
    passing,
    "remove",
    vi.fn(async () => {
      throw notRunning();
    }),
  );
  fireEvent.click(
    removal.slot.getByRole("button", { name: "Remove personal" }),
  );
  await removal.slot.findByText(RESTARTED_MESSAGE);
});

// --- Reviewer findings 5 and 6 ---
const stopped = (status: string) =>
  Object.assign(
    Error(
      `plugin "infisical" is not running (status: ${status} — load timed out)`,
    ),
    { code: "handler_error", status: 503 },
  );

test("a 503 for a stopped plugin is terminal: its own copy, no retry loop", async () => {
  expect(backendState(stopped("error"))).toBe("stopped");
  expect(backendState(stopped("disabled"))).toBe("stopped");
  expect(backendState(stopped("needs-configuration"))).toBe("stopped");
  expect(backendState(stopped("starting"))).toBe("starting");
  expect(backendState(stopped("loading"))).toBe("starting");
  let calls = 0;
  const slot = await section("status", {
    "status.get": () => {
      calls++;
      throw stopped("error");
    },
  });
  await slot.findByText(
    "The Infisical plugin failed to load. Open Settings → Plugins for the error, then Retry.",
  );
  expect(slot.queryByText(/retrying in/)).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(calls).toBe(2));
});

test("Cancel is disabled once Save has started submitting", async () => {
  let finish!: () => void;
  const submit = vi.fn(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  const { slot } = await form(passing, "update", submit);
  fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(
    (slot.getByRole("button", { name: "Cancel" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await act(async () => finish());
});

test("a failed background refresh keeps the list and says it couldn't refresh", async () => {
  let calls = 0;
  const slot = await section("identities", {
    "identities.list": () => {
      if (calls++ === 0)
        return {
          invalidCount: 0,
          providers: null,
          envMap: [],
          items: [row("kept-row")],
        };
      throw crashed();
    },
    "activity.list": () => [],
    "checks.run": () => [],
  });
  await slot.findByText("kept-row");
  fireEvent.click(slot.getByRole("button", { name: "Check kept-row" }));
  await slot.findByText("Couldn’t refresh identities.");
  expect(slot.getByText("kept-row")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(calls).toBe(3));
});

// --- Design conformance (design-conf.md) ---
test("not-running and version-mismatch copy is in words, not status codes", async () => {
  expect(callFailureMessage(stopped("disabled"), "x")).toBe(
    "The Infisical plugin is turned off. Turn it on in Settings → Plugins.",
  );
  expect(callFailureMessage(stopped("needs-configuration"), "x")).toBe(
    "The Infisical plugin isn’t running. Open Settings → Plugins to see why, then Retry.",
  );
  const mismatch = { code: "unknown_method", status: 404, message: "" };
  expect(callFailureMessage(mismatch, "x")).toBe(
    "This window may have an older version of the Infisical plugin. Reload the window, then try again.",
  );
  expect(formFailureMessage(mismatch, "x")).toBe(
    "This window may have an older version of the Infisical plugin. Cancel, reload the window and open the form again.",
  );
  const slot = await section("identities", {
    "identities.list": () => {
      throw mismatch;
    },
    "activity.list": () => [],
  });
  await slot.findByText(/Couldn’t load identities/);
});

test("screen readers hear the starting state once, not every second", async () => {
  const slot = await section("status", {
    "status.get": () => {
      throw notRunning();
    },
  });
  const live = await slot.findByText("Infisical plugin is starting…");
  expect(live.getAttribute("role")).toBe("status");
  expect(live.textContent).toBe("Infisical plugin is starting…");
  expect(slot.getByText(/retrying in \d+ s/).getAttribute("aria-hidden")).toBe(
    "true",
  );
});

test("the status line isn't a live region; a hidden status announces state changes only", async () => {
  const slot = await section("status", {
    "status.get": () => okStatus({ env: "pending" }),
  });
  await slot.findByText(/Infisical reachable/);
  const regions = slot.getAllByRole("status");
  expect(regions.map((r) => r.textContent)).toEqual([
    "Connection: reachable. Login-shell environment: capturing.",
  ]);
  expect(regions[0].className).toContain("sr-only");
});

test("paused and busy rows say Paused", async () => {
  const paused = (code: string) =>
    row(`${code}-row`, {
      lastCheck: {
        ok: false,
        code,
        field: "clientSecret",
        checkedAt: new Date().toISOString(),
        message: "Wait 30 s.",
        folders: [],
        warnings: [],
      },
    });
  const slot = await section("identities", {
    "identities.list": () => ({
      invalidCount: 0,
      providers: null,
      envMap: [],
      items: [paused("paused"), paused("busy")],
    }),
    "activity.list": () => [],
  });
  await slot.findByText("paused-row");
  expect(slot.getAllByText("Paused")).toHaveLength(2);
});

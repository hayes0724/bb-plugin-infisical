import { test, expect } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
test("spike: RPC opens an idle thread interaction without a CLI signal", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "infisical",
    sdk: { threads: { get: async () => makeThreadResponse({ id: "idle" }) } },
  });
  let done: Promise<unknown> | undefined;
  bb.rpc.register(
    defineRpcContract({
      open: { input: z.object({}), output: z.object({ ok: z.boolean() }) },
    }),
    {
      open: async () => {
        const t = await bb.sdk.threads.get({ threadId: "idle" });
        done = bb.ui.requestInput({
          threadId: t.id,
          rendererId: "identity",
          title: "Spike",
          payload: {},
        });
        return { ok: true };
      },
    },
  );
  expect(await harness.behavior.callRpc("open", {})).toEqual({ ok: true });
  expect(harness.inspection.pendingInteractions[0].threadId).toBe("idle");
  harness.behavior.cancelInteraction(
    harness.inspection.pendingInteractions[0].id,
  );
  await done;
  await harness.lifecycle.dispose();
});

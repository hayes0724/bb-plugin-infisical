import { expect, test } from "vitest";
import { cleanEnv } from "../src/environment";
import { maskFor, run } from "../src/engine";
test("child base environment strips Infisical and bb internals while preserving login-shell variables", async () => {
  const env = cleanEnv({
    ...process.env,
    INFISICAL_TOKEN: "fixture-infisical-token",
    BB_INTERNAL: "fixture-bb-internal",
    CODEX_THREAD_ID: "fixture-thread",
    USER_CUSTOM: "kept",
  });
  const result = await run(
    [
      process.execPath,
      "-e",
      "console.log(JSON.stringify({ custom:process.env.USER_CUSTOM, infisical:process.env.INFISICAL_TOKEN, bb:process.env.BB_INTERNAL, codex:process.env.CODEX_THREAD_ID }))",
    ],
    env,
    { timeout: 1000, mask: maskFor({}) },
  );
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ custom: "kept" });
});

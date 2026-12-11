import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    setupFiles: ["tests/setup.ts"],
    // Full jsdom renders of Settings take 5–17 s on an oversubscribed machine
    // (8 CPU burners on 4 cores); these budgets bound hangs, not speed.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Worker code runs on the edge runtime; its unit tests are pure and need no DOM.
    environment: "node",
    // Run from the repo root: `npx vitest run --config sync-worker/vitest.config.ts`
    include: ["sync-worker/src/**/*.test.ts"],
    testTimeout: 15_000,
  },
});

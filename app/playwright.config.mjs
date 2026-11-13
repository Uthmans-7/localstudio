import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  testMatch: "*.spec.mjs",
  globalSetup: "./tests/global-setup.mjs",
  workers: 1,
  fullyParallel: false,
  timeout: 240_000,
  reporter: [["list"], ["json", { outputFile: "../test-out/e2e-report.json" }]],
});

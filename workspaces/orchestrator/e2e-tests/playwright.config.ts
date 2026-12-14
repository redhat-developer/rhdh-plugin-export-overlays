import { defineConfig } from "@red-hat-developer-hub/e2e-test-utils/playwright-config";

/**
 * Orchestrator E2E configuration using the current RHDH frontend.
 */
export default defineConfig({
  projects: [
    {
      name: "orchestrator",
      // Hooks are bounded by the project timeout, not test.describe.configure():
      // this beforeAll installs SonataFlow, configures Loki and redeploys RHDH.
      timeout: 60 * 60 * 1000,
    },
  ],
});

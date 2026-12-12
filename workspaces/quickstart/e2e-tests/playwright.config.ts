import { defineConfig } from "@red-hat-developer-hub/e2e-test-utils/playwright-config";

/**
 * Quickstart plugin E2E test configuration using the current RHDH frontend.
 */
export default defineConfig({
  projects: [
    {
      name: "quickstart",
      // Keycloak OIDC login depends on a backend-to-Keycloak code exchange through
      // the cluster router; a single connection reset ("socket hang up") fails the
      // login. Allow one CI retry.
      retries: process.env.CI ? 1 : 0,
    },
  ],
});

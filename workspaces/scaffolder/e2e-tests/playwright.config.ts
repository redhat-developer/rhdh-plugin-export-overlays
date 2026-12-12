import { defineConfig } from "@red-hat-developer-hub/e2e-test-utils/playwright-config";

/**
 * Scaffolder workspace E2E configuration. Abbreviated project names keep the
 * OpenShift Route hostname within its 63-character limit.
 */
export default defineConfig({
  projects: [
    {
      name: "scaffolder-k8s",
      testMatch: /tests\/specs\/scaffolder-backend-module-kubernetes\.spec\.ts/,
    },
    {
      name: "scaffolder-http",
      testMatch:
        /tests\/specs\/scaffolder-backend-module-http-request\.spec\.ts/,
    },
  ],
});

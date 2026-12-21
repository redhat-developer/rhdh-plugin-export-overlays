import { baseConfig } from "@red-hat-developer-hub/e2e-test-utils/playwright-config";
import { defineConfig as playwrightDefineConfig } from "@playwright/test";

/**
 * Backstage workspace e2e test configuration.
 * Extends the base config from rhdh-e2e-test-utils.
 */
export default playwrightDefineConfig({
  ...baseConfig,
  workers: 4,
  timeout: 120000,
  projects: [
    {
      name: "backstage-github-org-discovery",
      testMatch: /tests\/specs\/github-org-discovery\.spec\.ts/,
    },
    {
      name: "backstage-github-discovery",
      testMatch: /tests\/specs\/github-discovery\.spec\.ts/,
      // GitHub discovery depends on a scheduled provider refresh and external API
      // availability; allow one retry before failing the PR check.
      retries: process.env.CI ? 1 : 0,
    },
    {
      name: "backstage-gitlab-discovery",
      testMatch: /tests\/specs\/gitlab-discovery\.spec\.ts/,
      // Like github-discovery, depends on a scheduled provider refresh and an
      // external GitLab instance; allow one retry before failing the PR check.
      retries: process.env.CI ? 1 : 0,
    },
    {
      name: "backstage-gitlab-events-discovery",
      testMatch: /tests\/specs\/gitlab-events-discovery\.spec\.ts/,
    },
    {
      name: "backstage-gitlab-events-org",
      testMatch: /tests\/specs\/gitlab-events-org\.spec\.ts/,
    },
    {
      name: "backstage-github-events",
      testMatch: /tests\/specs\/github-events-module\.spec\.ts/,
    },
    {
      name: "backstage-kubernetes",
      testMatch: /tests\/specs\/kubernetes-rbac\.spec\.ts/,
    },
    {
      name: "backstage-notifications",
      testMatch: /tests\/specs\/notifications\.spec\.ts/,
    },
    {
      name: "backstage-notifications-email",
      testMatch: /tests\/specs\/notifications-email\.spec\.ts/,
    },
    {
      name: "backstage-openssl-pqc-https",
      testMatch: /tests\/specs\/openssl-pqc-https\.spec\.ts/,
    },
    {
      // Namespace is the project name. The Helm route label is
      // redhat-developer-hub-<namespace> and must stay within 63 characters.
      name: "backstage-notif-email-pqc-ml-kem",
      testMatch: /tests\/specs\/notifications-email-pqc\.spec\.ts/,
    },
    {
      name: "backstage-signals",
      testMatch: /tests\/specs\/signals\.spec\.ts/,
    },
    {
      name: "backstage-techdocs",
      testMatch: /tests\/specs\/techdocs\.spec\.ts/,
      // ReportIssue depends on shadow-DOM text selection timing; allow one CI retry.
      retries: process.env.CI ? 1 : 0,
    },
    {
      name: "backstage-gitlab-scaffolder-actions",
      testMatch: /tests\/specs\/gitlab-scaffolder-actions\.spec\.ts/,
    },
    {
      name: "backstage-github-scaffolder-actions",
      testMatch: /tests\/specs\/github-scaffolder-actions\.spec\.ts/,
    },
    {
      name: "backstage-auth",
      testMatch: /tests\/specs\/auth\.spec\.ts/,
    },
    {
      name: "backstage-microsoft-auth",
      testMatch: /tests\/specs\/microsoft-auth\.spec\.ts/,
    },
    {
      name: "backstage-gitlab-auth",
      testMatch: /tests\/specs\/gitlab-auth\.spec\.ts/,
    },
    {
      name: "backstage-ldap-auth",
      testMatch: /tests\/specs\/ldap-auth\.spec\.ts/,
    },
    {
      name: "backstage-github-auth",
      testMatch: /tests\/specs\/github-auth\.spec\.ts/,
    },
    // Opt in until the search switch lands in the normal RHDH image and the
    // OpenShift fixture is verified. The PR image tag is only a temporary override.
    ...(process.env.ELASTICSEARCH_E2E === "1"
      ? [
          {
            name: "backstage-elasticsearch-japanese",
            testMatch: /tests\/specs\/elasticsearch-japanese\.spec\.ts/,
          },
        ]
      : []),
  ],
});

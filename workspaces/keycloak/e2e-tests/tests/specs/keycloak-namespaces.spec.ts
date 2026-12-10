import { randomBytes } from "node:crypto";
import { test, expect } from "@red-hat-developer-hub/e2e-test-utils/test";
import type { RHDHDeployment } from "@red-hat-developer-hub/e2e-test-utils/rhdh";
import type { LoginHelper } from "@red-hat-developer-hub/e2e-test-utils/helpers";
import type { Page } from "@playwright/test";
import { KeycloakHelper } from "@red-hat-developer-hub/e2e-test-utils/keycloak";
import {
  $,
  requireEnv,
  WorkspacePaths,
} from "@red-hat-developer-hub/e2e-test-utils/utils";
import {
  KEYCLOAK_NAMESPACE_CONFIG_DIR,
  KEYCLOAK_NAMESPACE_PROBE,
  KEYCLOAK_OUTSIDER,
  KEYCLOAK_OUTSIDER_SECRET,
} from "../support/constants/keycloak-namespaces";
import {
  EXPECTED_NAMESPACED_CATALOG,
  NAMESPACED_DEVELOPERS_REF,
  NAMESPACED_OUTSIDER_REF,
  readNamespacedCatalog,
  signInKeycloakUser,
} from "../support/helpers/keycloak-namespace-catalog";

/**
 * RHIDP-18089. One deployment with userNamespace and groupNamespace set to
 * different values. Sign-in uses oidcSubClaimMatchingKeycloakUserId because
 * preferredUsernameMatchingUserEntityName only looks up user:default/<name>.
 *
 * Catalog reads go through that signed-in user. A static external token is a
 * service principal, and the RBAC policy denies non-user credentials.
 */
test.describe("Keycloak namespaced users and groups", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(600_000);

  let outsiderPassword = "";

  test.beforeAll(async ({ rhdh }: { rhdh: RHDHDeployment }) => {
    test.info().annotations.push({
      type: "component",
      description: "catalog",
    });

    requireEnv(
      "KEYCLOAK_BASE_URL",
      "KEYCLOAK_CLIENT_ID",
      "KEYCLOAK_CLIENT_SECRET",
      "KEYCLOAK_REALM",
      "KEYCLOAK_LOGIN_REALM",
    );

    process.env.AUTH_KEYCLOAK_BASE_URL = process.env.KEYCLOAK_BASE_URL;
    process.env.AUTH_KEYCLOAK_CLIENT_ID = process.env.KEYCLOAK_CLIENT_ID;
    process.env.AUTH_KEYCLOAK_CLIENT_SECRET =
      process.env.KEYCLOAK_CLIENT_SECRET;
    process.env.AUTH_KEYCLOAK_REALM = process.env.KEYCLOAK_REALM;

    await rhdh.configure({
      auth: "guest",
      appConfig: `${KEYCLOAK_NAMESPACE_CONFIG_DIR}/app-config-rhdh.yaml`,
      dynamicPlugins: `${KEYCLOAK_NAMESPACE_CONFIG_DIR}/dynamic-plugins.yaml`,
      secrets: `${KEYCLOAK_NAMESPACE_CONFIG_DIR}/rhdh-secrets.yaml`,
      valueFile: `${KEYCLOAK_NAMESPACE_CONFIG_DIR}/value_file.yaml`,
      subscription: `${KEYCLOAK_NAMESPACE_CONFIG_DIR}/subscription.yaml`,
    });

    const namespace = rhdh.deploymentConfig.namespace;

    await test.runOnce(`keycloak-namespace-setup-${namespace}`, async () => {
      const password = randomBytes(24).toString("base64url");
      await rhdh.k8sClient.applySecretFromObject(
        KEYCLOAK_OUTSIDER_SECRET,
        { stringData: { password } },
        namespace,
      );

      const keycloakAdmin = new KeycloakHelper();
      await keycloakAdmin.connect({
        baseUrl: process.env.KEYCLOAK_BASE_URL!,
        username: "admin",
        password: "admin123",
      });
      const realm = process.env.KEYCLOAK_REALM!;
      // createUser keeps existing group membership on conflict. The shared
      // realm survives across runs, so recreate outsider with no groups.
      await keycloakAdmin.deleteUser(realm, KEYCLOAK_OUTSIDER.username);
      await keycloakAdmin.createUser(realm, {
        username: KEYCLOAK_OUTSIDER.username,
        email: KEYCLOAK_OUTSIDER.email,
        firstName: KEYCLOAK_OUTSIDER.firstName,
        lastName: KEYCLOAK_OUTSIDER.lastName,
        enabled: true,
        emailVerified: true,
        password,
      });
      const groups = await keycloakAdmin.getGroupsOfUser(
        realm,
        KEYCLOAK_OUTSIDER.username,
      );
      if (groups.length > 0) {
        throw new Error(
          `outsider must not belong to a Keycloak group, found: ${groups
            .map((group) => group.name)
            .join(", ")}`,
        );
      }
    });

    outsiderPassword = await readOutsiderPassword(namespace);

    const policyPath = WorkspacePaths.resolve(
      `${KEYCLOAK_NAMESPACE_CONFIG_DIR}/rbac-policy.yaml`,
    );
    const catalogPath = WorkspacePaths.resolve(
      `${KEYCLOAK_NAMESPACE_CONFIG_DIR}/catalog-entities.yaml`,
    );
    await $`kubectl apply -f ${policyPath} -n ${namespace}`;
    await $`kubectl apply -f ${catalogPath} -n ${namespace}`;

    await rhdh.deploy();
  });

  test("ingests users and groups into the configured namespaces", async ({
    page,
    loginHelper,
  }: {
    page: Page;
    loginHelper: LoginHelper;
  }) => {
    await expect
      .poll(() => readNamespacedCatalog(page, loginHelper), {
        timeout: 240_000,
        intervals: [15_000],
      })
      .toMatchObject(EXPECTED_NAMESPACED_CATALOG);
  });

  test("denies catalog read for the same group name in default", async ({
    page,
    loginHelper,
  }: {
    page: Page;
    loginHelper: LoginHelper;
  }) => {
    const session = await signInKeycloakUser(
      page,
      loginHelper,
      KEYCLOAK_OUTSIDER.username,
      outsiderPassword,
    );
    expect(session.userEntityRef).toBe(NAMESPACED_OUTSIDER_REF);
    expect(session.ownershipEntityRefs).not.toContain(
      NAMESPACED_DEVELOPERS_REF,
    );

    const response = await page.request.get(
      `/api/catalog/entities/by-name/component/default/${KEYCLOAK_NAMESPACE_PROBE}`,
      { headers: { Authorization: `Bearer ${session.token}` } },
    );
    expect([403, 404]).toContain(response.status());
  });
});

async function readOutsiderPassword(namespace: string): Promise<string> {
  const result = await $({
    stdio: ["pipe", "pipe", "pipe"],
  })`kubectl get secret ${KEYCLOAK_OUTSIDER_SECRET} -n ${namespace} -o jsonpath={.data.password}`;
  const encoded = (result.stdout ?? "").trim();
  if (!encoded) {
    throw new Error(
      `Secret ${KEYCLOAK_OUTSIDER_SECRET} in namespace ${namespace} has no password`,
    );
  }
  const password = Buffer.from(encoded, "base64").toString("utf8");
  if (!password) {
    throw new Error(
      `Secret ${KEYCLOAK_OUTSIDER_SECRET} in namespace ${namespace} has an empty password`,
    );
  }
  return password;
}

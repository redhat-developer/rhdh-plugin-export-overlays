import { test, expect, Page } from "@red-hat-developer-hub/e2e-test-utils/test";
import { $ } from "@red-hat-developer-hub/e2e-test-utils/utils";
import path from "path";

const setupScript = path.join(
  import.meta.dirname,
  "deploy-customization-provider.sh",
);

test.describe("Test tech-radar plugin", () => {
  test.skip(
    process.env.INSTALLATION_METHOD === "operator",
    "Operator default dynamic-plugins-root volume (2Gi) is too small for the current catalog-index plugins: install-dynamic-plugins fails with ENOSPC (operator-dynamic-plugins-root-enospc)",
  );

  test.beforeAll(async ({ rhdh }) => {
    const project = rhdh.deploymentConfig.namespace;
    await rhdh.configure({
      auth: "keycloak",
    });
    await $`bash ${setupScript} ${project}`;
    process.env.TECH_RADAR_DATA_URL = (
      await rhdh.k8sClient.getRouteLocation(
        project,
        "test-backstage-customization-provider",
      )
    ).replace("http://", "");
    await rhdh.deploy();
  });

  test.beforeEach(async ({ loginHelper }) => {
    await loginHelper.loginAsKeycloakUser();
  });

  test("Verify tech-radar", async ({ page, uiHelper }) => {
    await uiHelper.openSidebar("Tech Radar");
    await uiHelper.verifyHeading("Tech Radar");
    await uiHelper.verifyHeading("Company Radar");

    await verifyRadarDetails(page, "Adopt", "TypeScript");
    await verifyRadarDetails(page, "Trial", "Go");
    await verifyRadarDetails(page, "Assess", "Tekton");
    await verifyRadarDetails(page, "Hold", "Cobol");
  });
});

async function verifyRadarDetails(page: Page, section: string, text: string) {
  const sectionLocator = page.locator(".bui-Flex").filter({ hasText: section });
  const heading = sectionLocator.getByText(section.toLowerCase(), {
    exact: true,
  });
  const item = sectionLocator
    .locator("..")
    .getByRole("button", { name: text, exact: true });

  await heading.scrollIntoViewIfNeeded();
  await expect(heading).toBeVisible();
  await expect(item).toBeVisible();
}

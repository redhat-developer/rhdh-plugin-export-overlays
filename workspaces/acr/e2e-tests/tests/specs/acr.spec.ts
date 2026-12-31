import { expect, test } from "@red-hat-developer-hub/e2e-test-utils/test";

test.describe("Test ACR plugin", () => {
  test.skip(
    process.env.INSTALLATION_METHOD === "operator",
    "Operator default dynamic-plugins-root volume (2Gi) is too small for the current catalog-index plugins: install-dynamic-plugins fails with ENOSPC (operator-dynamic-plugins-root-enospc)",
  );

  const dateRegex =
    /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s\d{1,2},\s\d{4}/gm;

  test.beforeAll(async ({ rhdh }) => {
    // Community plugins publish to ghcr.io; nightly mode resolves {{inherit}} to RHEC by default.
    const ghcrRegistry = "ghcr.io/redhat-developer/rhdh-plugin-export-overlays";
    process.env.NIGHTLY_DPDY_OCI_REGISTRY_MAP = JSON.stringify({
      [ghcrRegistry]: ["@backstage-community/plugin-acr"],
    });
    await rhdh.configure({ auth: "guest" });
    await rhdh.deploy();
  });

  test.beforeEach(async ({ loginHelper }) => {
    await loginHelper.loginAsGuest();
  });

  test("Verify ACR Images are visible", async ({ uiHelper, page }) => {
    await uiHelper.openCatalogSidebar("Component");
    await uiHelper.clickLink("acr-test-entity");

    // Same pattern as argocd #3478 e2e fix (group button + menuitemradio).
    // ACR NFS alpha registers title "ACR images", group development.
    await uiHelper.clickButtonByLabel("Development");
    await page.getByRole("menuitemradio", { name: "ACR images" }).click();

    await uiHelper.verifyHeading(
      "Azure Container Registry Repository: hello-world",
    );
    // ACR API at rhdhqetest.azurecr.io can take ~11s to respond,
    // exceeding the default 10s Playwright timeout. Wait for the first
    // row with an explicit 30s timeout; once data arrives, the rest
    // resolve immediately.
    await expect(page.locator("tr").filter({ hasText: "latest" })).toBeVisible({
      timeout: 30_000,
    });

    await uiHelper.verifyRowInTableByUniqueText("latest", [dateRegex]);
    await uiHelper.verifyRowInTableByUniqueText("v1", [dateRegex]);
    await uiHelper.verifyRowsInTable(["v2", "v3"]);
  });
});

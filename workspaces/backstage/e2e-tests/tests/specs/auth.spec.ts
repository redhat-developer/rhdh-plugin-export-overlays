import { expect, test } from "@red-hat-developer-hub/e2e-test-utils/test";

test.describe("Auth plugin", { tag: "@auth-tests" }, () => {
  test.skip(
    process.env.INSTALLATION_METHOD === "operator",
    "Operator default dynamic-plugins-root volume (2Gi) is too small for the current catalog-index plugins: install-dynamic-plugins fails with ENOSPC (operator-dynamic-plugins-root-enospc)",
  );

  test.beforeAll(async ({ rhdh }) => {
    await rhdh.configure({
      auth: "guest",
      appConfig: "tests/config/auth/app-config-rhdh.yaml",
      dynamicPlugins: "tests/config/auth/dynamic-plugins.yaml",
    });
    await rhdh.deploy();
  });

  test.beforeEach(async ({ loginHelper }) => {
    await loginHelper.loginAsGuest();
  });

  test("Verify auth plugin renders on /oauth2 route", async ({ page }) => {
    await page.goto("/oauth2/authorize/test-session");
    // 400 is expected — we don't have a real OAuth token, but the error
    // confirms the auth plugin loaded and the backend rejected the session.
    await expect(page.getByText("Authorization Error")).toBeVisible();
    await expect(page.getByText("HTTP 400: Bad Request")).toBeVisible();
  });
});

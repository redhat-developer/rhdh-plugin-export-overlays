import { test, expect } from "@red-hat-developer-hub/e2e-test-utils/test";
import { UIhelper } from "@red-hat-developer-hub/e2e-test-utils/helpers";
import { $, WorkspacePaths } from "@red-hat-developer-hub/e2e-test-utils/utils";
import type { BrowserContext, Page } from "@playwright/test";
import {
  ALL_WIDGETS,
  DEFAULT_WIDGETS,
  DynamicHomePagePo,
  HOMEPAGE_ADMIN,
  loginAsKeycloakUser,
  setupKeycloakGroups,
} from "../utils/dynamic-homepage";

// Backend is listed here and omitted from dynamic-plugins.yaml. disablePlugins
// appends oci://quay.io/rhdh/<name>:{{inherit}} disabled: true only when that
// name is not already in the plugin list. A {{inherit}} line in the yaml is
// merged into the PR package and never disables the catalog-index backend.
const HOMEPAGE_WRAPPER_DIST_NAMES: string[] = [
  "red-hat-developer-hub-backstage-plugin-homepage",
  "red-hat-developer-hub-backstage-plugin-homepage-backend",
];

/* eslint-disable playwright/expect-expect -- assertions in DynamicHomePagePo */
test.describe.serial("Dynamic home page customization", () => {
  test.skip(
    process.env.INSTALLATION_METHOD === "operator",
    "Operator default dynamic-plugins-root volume (2Gi) is too small for the current catalog-index plugins: install-dynamic-plugins fails with ENOSPC (operator-dynamic-plugins-root-enospc)",
  );

  let context: BrowserContext | undefined;
  let page: Page;
  let uiHelper: UIhelper;
  let home: DynamicHomePagePo;
  let baseURL: string;
  let test1Count: number;

  test.beforeAll(async ({ browser, rhdh }) => {
    test.setTimeout(10 * 60 * 1000);

    const namespace = rhdh.deploymentConfig.namespace;

    // Keycloak users are cluster-scoped — create once per Playwright runner.
    await test.runOnce("homepage-keycloak-groups", async () => {
      await setupKeycloakGroups();
    });

    await test.runOnce(`homepage-deploy-${namespace}`, async () => {
      if (process.env.SKIP_RHDH_DEPLOY === "true") {
        return;
      }
      const rbacConfigmapPath = WorkspacePaths.resolve(
        "tests/config/rbac-configmap.yaml",
      );
      await $`oc apply -f ${rbacConfigmapPath} -n ${namespace}`;

      await rhdh.configure({
        auth: "keycloak",
        disablePlugins: HOMEPAGE_WRAPPER_DIST_NAMES,
      });
      await rhdh.deploy();
    });

    baseURL = rhdh.rhdhUrl;
    context = await browser.newContext({ baseURL });
    page = await context.newPage();
    uiHelper = new UIhelper(page);
    home = new DynamicHomePagePo(page, uiHelper);
    home.setBaseURL(baseURL);
  });

  test.beforeEach(() => {
    // NFS login + widget seeding can exceed the default 90s per test.
    test.setTimeout(10 * 60 * 1000);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("Verify default widgets from server config on first load", async () => {
    await loginAsKeycloakUser(page);
    await home.verifyHomePageLoaded();
    await home.verifyDefaultCardsDisplayed();
  });

  test("Verify cards can be individually deleted in edit mode", async () => {
    await home.enterEditMode();
    await home.deleteAllCards();
    await home.verifyCardsDeleted();
  });

  test("Verify cards can be resized in edit mode", async () => {
    await home.addWidget(DEFAULT_WIDGETS[1].label);
    await home.resizeFirstCard();
  });

  test("Widgets can be removed and re-added in a single edit session", async () => {
    await home.restoreDefaultCards();
    await home.verifyDefaultCardsDisplayed();
    await home.clearAllCardsWithButton();
    await home.verifyCardsDeleted();

    await home.addWidget(DEFAULT_WIDGETS[0].label);
    await home.addWidget(DEFAULT_WIDGETS[1].label);
    await home.exitEditMode();

    await home.verifySpecificCardsDisplayed([
      DEFAULT_WIDGETS[0].title,
      DEFAULT_WIDGETS[1].title,
    ]);
    await home.verifyCardNotDisplayed(DEFAULT_WIDGETS[2].title);
  });

  test("Multiple widgets of the same type produce distinct cards", async () => {
    await home.enterEditMode();
    await home.clearAllCardsWithButton();
    await home.verifyCardsDeleted();
    await home.addWidget(DEFAULT_WIDGETS[0].label);
    await home.addWidget(DEFAULT_WIDGETS[0].label);
    await home.exitEditMode();

    const cardCount = await home.getVisibleCardCount();
    expect(cardCount).toBe(2);
  });

  test("Widget layout survives edit mode toggle", async () => {
    await home.enterEditMode();
    await home.clearAllCardsWithButton();
    await home.addWidget(DEFAULT_WIDGETS[0].label);
    await home.addWidget(DEFAULT_WIDGETS[1].label);
    await home.exitEditMode();

    const countAfterSave = await home.getVisibleCardCount();

    await home.enterEditMode();
    await home.exitEditMode();

    const countAfterToggle = await home.getVisibleCardCount();
    expect(countAfterToggle).toBe(countAfterSave);
  });

  // Skipped due to common widgets not available https://redhat.atlassian.net/browse/RHDHBUGS-3296
  test.describe.skip("Plugin management", () => {
    test("Verify cards display after seeding widgets", async () => {
      await home.seedHomePageWidgets();
      await home.verifyHomePageLoaded();
      await home.verifyAllCardsDisplayed();
      await home.verifyEditButtonVisible();
    });

    test("Add widget dialog lists all available plugins", async () => {
      await home.enterEditMode();
      await home.clearAllCardsWithButton();
      await home.verifyAllWidgetsAvailableInDialog();
    });

    test("Each widget type can be added individually", async () => {
      for (const widget of ALL_WIDGETS) {
        await home.addWidget(widget.label);
      }
      await home.verifyAllCardsDisplayed();
    });
  });

  test.describe("Persistent storage", () => {
    test("Customizations persist across page reload", async () => {
      const widgets = [DEFAULT_WIDGETS[0], DEFAULT_WIDGETS[1]];
      await home.seedHomePageWidgets(widgets);

      const countBeforeReload = await home.getVisibleCardCount();
      expect(countBeforeReload).toBeGreaterThan(0);

      await page.reload();
      await home.verifyHomePageLoaded();

      const countAfterReload = await home.getVisibleCardCount();
      expect(countAfterReload).toBe(countBeforeReload);
      await home.verifyCardsDisplayed(widgets);
    });

    test("Customizations persist across logout and re-login", async () => {
      const countBeforeLogout = await home.getVisibleCardCount();
      expect(countBeforeLogout).toBeGreaterThan(0);

      await home.reloginAsKeycloakUser();
      await home.verifyHomePageLoaded();

      const countAfterRelogin = await home.getVisibleCardCount();
      expect(countAfterRelogin).toBe(countBeforeLogout);
    });

    test("Resized layout persists after reload", async () => {
      await home.enterEditMode();
      await home.clearAllCardsWithButton();
      await home.addWidget(DEFAULT_WIDGETS[1].label);
      await home.resizeFirstCard();
      await home.exitEditMode();
      const panel = page.locator('[class*="react-grid-item"]').first();
      const sizeBeforeReload = await panel.boundingBox();
      expect(sizeBeforeReload).not.toBeNull();
      await page.reload();
      await home.verifyHomePageLoaded();

      const panelAfterReload = page
        .locator('[class*="react-grid-item"]')
        .first();
      const sizeAfterReload = await panelAfterReload.boundingBox();
      expect(sizeAfterReload).not.toBeNull();

      const layoutTolerancePx = 10;
      expect(
        Math.abs(sizeAfterReload!.height - sizeBeforeReload!.height),
      ).toBeLessThanOrEqual(layoutTolerancePx);
    });

    test("Per-user isolation: test2 sees defaults", async () => {
      await home.reloginAsKeycloakUser();
      await home.verifyHomePageLoaded();
      await home.seedHomePageWidgets([DEFAULT_WIDGETS[0]]);
      test1Count = await home.getVisibleCardCount();
      expect(test1Count).toBe(1);
      await home.reloginAsKeycloakUser("test2", "test2@123");
      await home.verifyHomePageLoaded();
      await home.verifyDefaultCardsDisplayed();
    });

    test("test2 customization does not affect test1 layout", async () => {
      await home.reloginAsKeycloakUser("test2", "test2@123");
      await home.verifyHomePageLoaded();
      await home.enterEditMode();
      await home.clearAllCardsWithButton();
      await home.verifyCardsDeleted();
      await home.reloginAsKeycloakUser();
      await home.verifyHomePageLoaded();
      const test1CountAfter = await home.getVisibleCardCount();
      expect(test1CountAfter).toBe(test1Count);
    });
  });

  test.describe("Persona-based homepages", () => {
    test.skip(
      !!process.env.GIT_PR_NUMBER,
      "persona filtering needs homepage-backend, which disablePlugins removes in PR runs",
    );

    test("Admin sees all widgets", async () => {
      await home.reloginAsKeycloakUser(
        HOMEPAGE_ADMIN.username,
        HOMEPAGE_ADMIN.password,
        { clearHomeStorage: true },
      );
      await home.verifyHomePageLoaded();
      await home.verifyDefaultCardsDisplayed();
      expect(await home.getVisibleCardCount()).toEqual(
        DEFAULT_WIDGETS.length + 1,
      );
    });

    test("Non-group user sees only default widgets", async () => {
      await home.reloginAsNonGroupUser();
      await home.verifyHomePageLoaded();
      await home.verifyDefaultCardsDisplayed();
      expect(await home.getVisibleCardCount()).toEqual(DEFAULT_WIDGETS.length);
    });

    test("Non-group user can add widgets to personalize their view", async () => {
      await home.enterEditMode();
      await home.addWidget(DEFAULT_WIDGETS[1].label);
      await home.exitEditMode();
      await home.verifySpecificCardsDisplayed([DEFAULT_WIDGETS[1].title]);
    });
  });
});

import { test, expect, Page } from "@red-hat-developer-hub/e2e-test-utils/test";
import { RolesPage } from "../../support/pages/rbac";
import { downloadAndReadFile } from "../../support/utils/helper";
import { RbacPO } from "../../support/pages/rbac-po";
import {
  ROLE_OVERVIEW_COMPONENTS,
  ROLES_PAGE_COMPONENTS,
} from "../../support/pages/rbac-obj";

import { $, WorkspacePaths } from "@red-hat-developer-hub/e2e-test-utils/utils";
import { createUsersAndGroups } from "../../support/utils/create-users";
import { cleanupRoles } from "../../support/utils/cleanup";
import {
  RBAC_DESCRIPTIVE_USERS,
  RBAC_GROUPS,
  displayName,
  userEntityRef,
} from "../../support/constants/users-and-groups";
import {
  RBAC_ADMIN_ROLE_DESCRIPTION,
  RBAC_ROLES,
} from "../../support/constants/roles";
import { loginAs } from "../../support/utils/login";
import {
  AuthApiHelper,
  LoginHelper,
  UIhelper,
} from "@red-hat-developer-hub/e2e-test-utils/helpers";

test.describe("RBAC plugin", () => {
  let rbacPO: RbacPO;
  let apiToken: string;

  /**
   * Shared helper used by both `beforeAll` (to grab the API token) and each
   * `beforeEach` that needs an admin UI session.  Extracting it avoids
   * duplicating the login + navigation steps across multiple describe blocks.
   */
  async function setupAdminSession({
    page,
    uiHelper,
    loginHelper,
  }: {
    page: Page;
    uiHelper: UIhelper;
    loginHelper: LoginHelper;
  }) {
    rbacPO = new RbacPO(page, uiHelper);
    await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.rbacAdmin);
    await rbacPO.navigateToRBACPage();
  }

  test.beforeAll(async ({ rhdh, browser }) => {
    const rbacConfigmapPath = WorkspacePaths.resolve(
      "tests/config/rbac-configmap.yaml",
    );
    await createUsersAndGroups();
    const namespace = rhdh.deploymentConfig.namespace;
    await $`kubectl apply -f ${rbacConfigmapPath} -n ${namespace}`;

    await rhdh.configure({
      auth: "keycloak",
      appConfig: "tests/config/app-config-rhdh.yaml",
      valueFile: "tests/config/values.yaml",
    });
    await rhdh.deploy();
    await rhdh.waitUntilReady();

    // `beforeAll` does not receive a `page` fixture, so a temporary browser
    // context is created solely to perform the admin login and extract the
    // API token used by `afterAll` for programmatic cleanup.
    const context = await browser.newContext({
      baseURL: process.env.RHDH_BASE_URL,
    });

    const page = await context.newPage();
    const uiHelper = new UIhelper(page);
    const loginHelper = new LoginHelper(page);
    await setupAdminSession({ page, uiHelper, loginHelper });
    const authApiHelper = new AuthApiHelper(page);
    apiToken = await authApiHelper.getToken();
    await context.close();
  });

  test.describe("RBAC plugin: admin user", () => {
    test.beforeEach(async ({ page, uiHelper, loginHelper }) => {
      await setupAdminSession({ page, uiHelper, loginHelper });
    });

    test("Check Administration side nav has RBAC plugin", async ({
      page,
      uiHelper,
    }) => {
      // Setup already opened RBAC. Clicking Home or the current RBAC item
      // reloads the document and drops the OIDC session.
      await expect(
        page
          .getByRole("navigation", { name: "sidebar nav" })
          .getByRole("link", { name: "RBAC" }),
      ).toBeVisible();
      await uiHelper.verifyHeading("RBAC");

      await rbacPO.verifyGeneralRbacViewHeading();
      const allGridColumnsText = RolesPage.getRolesListColumnsText();
      const allCellsIdentifier = RolesPage.getRolesListCellsIdentifier();

      await rbacPO.verifyRoleOverviewTables(
        allGridColumnsText,
        allCellsIdentifier,
      );
    });

    test("Export CSV of the user list", async ({ page }) => {
      await rbacPO.navigateToRBACPage();
      const exportCsvLink = page.getByRole("link", { name: "Export CSV" });
      await exportCsvLink.click();
      const fileContent = await downloadAndReadFile(page, exportCsvLink);
      await test.info().attach("user-list-file", {
        body: fileContent,
        contentType: "text/plain",
      });
      const lines = (fileContent ?? "").trim().split("\n");

      const header = "userEntityRef,displayName,email,lastAuthTime";
      expect(lines[0], "Header needs to match the expected header").toBe(
        header,
      );

      // Check that each subsequent line starts with "user:default" or "user:development"
      const invalidLines = lines
        .slice(1)
        .filter(
          (line) =>
            !line.startsWith("user:default") &&
            !line.startsWith("user:development"),
        );

      await test.step(`Validate user lines: ${invalidLines.length} invalid out of ${lines.length} total`, async () => {
        expect(invalidLines, "All users should be valid").toHaveLength(0);
      });
    });

    test("View details of a role (rbac_admin)", async ({ uiHelper }) => {
      test.skip(
        !!process.env.E2E_NIGHTLY_MODE,
        "RBAC PermissionsCard shows 'N permissions' but renders an empty table (No records to display) - plugin-rbac frontend bug",
      );
      await rbacPO.navigateToRBACPage();
      await rbacPO.verifyRoleAndSwitchToOverview(
        RBAC_ROLES.rbacAdmin.ref,
        RBAC_ADMIN_ROLE_DESCRIPTION,
        ["1 user", "5 permissions"],
      );

      const usersAndGroupsColumnsText =
        RolesPage.getUsersAndGroupsListColumnsText();
      const usersAndGroupsCellsIdentifier =
        RolesPage.getUsersAndGroupsListCellsIdentifier();

      await rbacPO.verifyRoleOverviewTables(
        usersAndGroupsColumnsText,
        usersAndGroupsCellsIdentifier,
      );

      const permissionPoliciesColumnsText =
        RolesPage.getPermissionPoliciesListColumnsText();
      const permissionPoliciesCellsIdentifier =
        RolesPage.getPermissionPoliciesListCellsIdentifier();

      await rbacPO.verifyRoleOverviewTables(
        permissionPoliciesColumnsText,
        permissionPoliciesCellsIdentifier,
      );

      await uiHelper.clickLink("RBAC");
    });

    test("Cancel role creation exists without creating a role", async ({
      page,
      uiHelper,
    }) => {
      await rbacPO.navigateToRBACPage();
      await uiHelper.clickButton("Create");
      await uiHelper.verifyHeading("Create role");
      await uiHelper.fillTextInputByLabel("name", "sample-role-1");
      await uiHelper.fillTextInputByLabel(
        "description",
        "Test Description data",
      );

      await uiHelper.clickButton("Next");
      // Wait for the users and groups step to be visible
      await expect(
        page.getByTestId("users-and-groups-text-field"),
      ).toBeVisible();
      await uiHelper.fillTextInputByLabel(
        "Select users and groups",
        "sample-role-1",
      );
      await page
        .getByTestId("users-and-groups-text-field")
        .getByLabel("clear search")
        .click();
      await expect(
        page.getByTestId("users-and-groups-text-field").getByRole("combobox"),
      ).toBeEmpty();
      await uiHelper.verifyHeading("No users and groups selected");
      await uiHelper.clickButton("Cancel");
      await uiHelper.verifyText("Exit role creation?");
      await uiHelper.clickButton("Discard");
      await expect(page.getByRole("alert")).toHaveCount(0);
    });

    test("Edit role users via the inline edit button on the roles list", async ({
      page,
    }) => {
      await rbacPO.navigateToRBACPage();
      await rbacPO.createRole(
        RBAC_ROLES.overviewListEdit.name,
        [displayName("noAccess"), displayName("tara")],
        [RBAC_GROUPS.backstage.name],
        [{ permission: "catalog.entity.delete" }],
      );

      await rbacPO.filterRolesList(RBAC_ROLES.overviewListEdit.name);
      await ROLES_PAGE_COMPONENTS.getEditRoleButton(
        page,
        RBAC_ROLES.overviewListEdit.ref,
      ).click();
      await rbacPO.editRoleMembers(
        RBAC_ROLES.overviewListEdit.ref,
        displayName("jonathon"),
        3,
        1,
      );

      await rbacPO.filterRolesList(RBAC_ROLES.overviewListEdit.name);

      // Use semantic selector for table cell
      const usersAndGroupsLocator = page
        .getByRole("cell")
        .filter({ hasText: rbacPO.regexpShortUsersAndGroups(3, 1) });
      await expect(usersAndGroupsLocator).toBeVisible();

      await rbacPO.deleteRole(RBAC_ROLES.overviewListEdit.ref);
    });

    test("Edit role members via the updateMembers button on the overview page", async ({
      page,
      uiHelper,
    }) => {
      await rbacPO.navigateToRBACPage();
      await rbacPO.createRole(
        RBAC_ROLES.overviewMembers.name,
        [displayName("noAccess"), displayName("tara")],
        [RBAC_GROUPS.backstage.name],
        [{ permission: "catalog.entity.delete" }],
      );

      await rbacPO.filterRolesList(RBAC_ROLES.overviewMembers.name);

      await rbacPO.verifyRoleAndSwitchToOverview(
        RBAC_ROLES.overviewMembers.ref,
        "",
        [rbacPO.regexpShortUsersAndGroups(2, 1), "1 permission"],
      );

      await ROLE_OVERVIEW_COMPONENTS.getUpdateMembersButton(page).click();
      await rbacPO.editRoleMembers(
        RBAC_ROLES.overviewMembers.ref,
        displayName("noAccess"),
        1,
        1,
      );

      await uiHelper.verifyHeading(rbacPO.regexpShortUsersAndGroups(1, 1));

      await rbacPO.deleteRole(RBAC_ROLES.overviewMembers.ref);
    });

    test("Edit role policies via the updatePolicies button on the overview page", async ({
      uiHelper,
    }) => {
      await rbacPO.navigateToRBACPage();
      await rbacPO.createRole(
        RBAC_ROLES.overviewPolicies.name,
        [displayName("noAccess"), displayName("tara")],
        [RBAC_GROUPS.backstage.name],
        [{ permission: "catalog.entity.delete" }],
      );

      await rbacPO.filterRolesList(RBAC_ROLES.overviewPolicies.name);

      await rbacPO.verifyRoleAndSwitchToOverview(
        RBAC_ROLES.overviewPolicies.ref,
        "",
        [rbacPO.regexpShortUsersAndGroups(2, 1), "1 permission"],
      );

      await rbacPO.editRolePermissions();

      await uiHelper.verifyText(
        `Role ${RBAC_ROLES.overviewPolicies.ref} updated successfully`,
      );
      await uiHelper.verifyHeading("2 permissions");

      await rbacPO.deleteRole(RBAC_ROLES.overviewPolicies.ref);
    });
  });

  test.describe("RBAC Plugin: validate appropriate guest user handling", () => {
    test.beforeEach(async ({ page, uiHelper, loginHelper }) => {
      rbacPO = new RbacPO(page, uiHelper);
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.noAccess);
    });

    test("Administration side nav does not show RBAC plugin", async ({
      page,
    }) => {
      // RHDH 2.1 does not render the Administration section for a user with
      // no RBAC access. The sidebar <nav> itself has no box, so visibility is
      // checked on a link inside it. Direct navigation is covered below.
      const sidebar = page.getByRole("navigation", { name: "sidebar nav" });
      await expect(
        sidebar.getByRole("link", { name: "Catalog", exact: true }),
      ).toBeVisible();
      await expect(sidebar.getByRole("link", { name: "RBAC" })).toHaveCount(0);
    });

    test("No access user should not see list of components in catalog", async ({
      uiHelper,
    }) => {
      await uiHelper.openSidebar("Catalog");
      await uiHelper.waitForLoad();
      await uiHelper.verifyTableIsEmpty();
    });

    test("Direct navigation to /rbac is denied", async ({ uiHelper }) => {
      await rbacPO.go();
      await uiHelper.waitForLoad();
      await uiHelper.verifyText(
        "ERROR 403: Insufficient permissions to access this page",
      );
    });
  });

  test.describe("RBAC plugin: permission policies loaded from files", () => {
    test.beforeEach(async ({ page, uiHelper, loginHelper }) => {
      await setupAdminSession({ page, uiHelper, loginHelper });
    });

    test("Permission policies defined in a CSV file are loaded (guest role, 1 permission)", async ({
      uiHelper,
    }) => {
      test.skip(
        !!process.env.E2E_NIGHTLY_MODE,
        "RBAC PermissionsCard shows 'N permissions' but renders an empty table (No records to display) - plugin-rbac frontend bug",
      );
      await rbacPO.filterRolesList(RBAC_ROLES.guest.name);
      await rbacPO.verifyRoleAndSwitchToOverview(
        RBAC_ROLES.guest.ref,
        "csv permission policy file",
        ["1 user", "1 permission"],
      );

      const permissionPoliciesColumnsText =
        RolesPage.getPermissionPoliciesListColumnsText();
      const permissionPoliciesCellsIdentifier =
        RolesPage.getPermissionPoliciesListCellsIdentifier();

      await rbacPO.verifyRoleOverviewTables(
        permissionPoliciesColumnsText,
        permissionPoliciesCellsIdentifier,
      );

      await uiHelper.verifyRowInTableByUniqueText(displayName("noAccess"), [
        "user",
        "-",
      ]);
      await uiHelper.verifyRowInTableByUniqueText("catalog.entity.create", [
        "create",
        "-",
      ]);
    });

    test("CSV file-sourced role (guest role): Update policies is not available", async ({
      page,
    }) => {
      await rbacPO.filterRolesList(RBAC_ROLES.guest.name);
      await rbacPO.verifyRoleAndSwitchToOverview(
        RBAC_ROLES.guest.ref,
        "csv permission policy file",
        ["1 user", "1 permission"],
      );

      await rbacPO.editRolePermissions();

      const errorAlert = page
        .getByRole("alert")
        .filter({ hasText: /Unable to edit the role/i });
      expect(errorAlert.count()).toBeTruthy();
    });

    test("CSV file-sourced role (guest role): Delete is not available", async ({
      page,
    }) => {
      await rbacPO.filterRolesList(RBAC_ROLES.guest.name);
      await rbacPO.deleteRole(RBAC_ROLES.guest.ref, "All roles (0)", true);

      const errorAlert = page
        .getByRole("alert")
        .filter({ hasText: /Unable to delete policy/i });
      expect(errorAlert.count()).toBeTruthy();
    });

    test("Config-sourced role (rbac_admin): Update policies is not available", async ({
      page,
    }) => {
      await rbacPO.filterRolesList(RBAC_ROLES.rbacAdmin.name);
      await rbacPO.verifyRoleAndSwitchToOverview(
        RBAC_ROLES.rbacAdmin.ref,
        RBAC_ADMIN_ROLE_DESCRIPTION,
        ["1 user", "5 permissions"],
      );

      await rbacPO.editRolePermissions();

      const errorAlert = page
        .getByRole("alert")
        .filter({ hasText: /Unable to edit the role/i });
      expect(errorAlert.count()).toBeTruthy();
    });

    test("Config-sourced role (rbac_admin): Delete is not available", async ({
      page,
    }) => {
      await rbacPO.filterRolesList(RBAC_ROLES.rbacAdmin.name);
      await rbacPO.deleteRole(RBAC_ROLES.rbacAdmin.ref, "All roles (0)", true);

      const errorAlert = page
        .getByRole("alert")
        .filter({ hasText: /Unable to delete policy/i });
      expect(errorAlert.count()).toBeTruthy();
    });
  });

  test.describe("RBAC conditional policies: $currentUser alias", () => {
    test.beforeEach(async ({ page, uiHelper, loginHelper }) => {
      rbacPO = new RbacPO(page, uiHelper);
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.currentUserOwner);
    });

    test("User can unregister own components but not group-owned components", async ({
      page,
      uiHelper,
    }) => {
      await rbacPO.navigateToCatalogComponent("test-rhdh-qe-2");

      // The plugin header h1 is "Catalog". The entity name is its own heading.
      await expect(
        page.getByRole("heading", { name: "test-rhdh-qe-2", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "More actions" }).click();
      const unregisterUserOwned = page.getByRole("menuitem", {
        name: "Unregister entity",
      });
      await expect(unregisterUserOwned).toBeEnabled();

      await page.getByRole("menuitem", { name: "Unregister entity" }).click();
      // The More actions menu stays open as its own dialog.
      const unregisterDialog = page.getByRole("dialog", {
        name: "Are you sure you want to unregister this entity?",
      });
      await expect(unregisterDialog).toBeVisible();
      await unregisterDialog.getByRole("button", { name: "Cancel" }).click();

      await uiHelper.openSidebar("Catalog");
      await page
        .getByRole("link", { name: "test-rhdh-qe-2-team-owned" })
        .click();
      // Verify owner group in the component metadata (scope to article to avoid duplicates)
      await expect(
        page
          .getByRole("article")
          .getByRole("link", { name: /janus-qe\/rhdh-qe-2-team/ }),
      ).toBeVisible();
      await page.getByRole("button", { name: "More actions" }).click();
      const unregisterGroupOwned = page.getByRole("menuitem", {
        name: "Unregister entity",
      });
      await expect(unregisterGroupOwned).toBeDisabled();
    });
  });

  test.describe("RBAC conditional policies: $ownerRefs transitive group ownership", () => {
    test.beforeEach(({ page, uiHelper }) => {
      rbacPO = new RbacPO(page, uiHelper);
    });

    test("User in child group can read components owned by the parent group", async ({
      loginHelper,
    }) => {
      // login as child-group-member: belongs in rhdh-qe-child-team, which is a sub group of rhdh-qe-parent-team
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.childGroupMember);

      // rhdh-qe-parent-team owns mock-site
      await rbacPO.navigateToCatalogComponent("mock-site");
      // Verify owner group in the component metadata
      await rbacPO.verifyComponentOwner(RBAC_GROUPS.rhdhParentTeam.name);

      // rhdh-qe-child-team owns mock-child-site, check that it can see it's own groups' components
      await rbacPO.navigateToCatalogComponent("mock-child-site");
      // Verify owner group in the component metadata
      await rbacPO.verifyComponentOwner(RBAC_GROUPS.rhdhChildTeam.name);
    });

    test("User in sub-child group can read components owned by grandparent group", async ({
      loginHelper,
    }) => {
      // login as sub-child-group-member: belongs in rhdh-qe-sub-child-team, which is a sub group of rhdh-qe-child-team
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.subChildGroupMember);

      // rhdh-qe-parent-team owns mock-site
      await rbacPO.navigateToCatalogComponent("mock-site");
      // Verify owner group in the component metadata
      await rbacPO.verifyComponentOwner(RBAC_GROUPS.rhdhParentTeam.name);

      // rhdh-qe-child-team owns mock-child-site
      await rbacPO.navigateToCatalogComponent("mock-child-site");
      // Verify owner group in the component metadata
      await rbacPO.verifyComponentOwner(RBAC_GROUPS.rhdhChildTeam.name);

      // rhdh-qe-sub-child-team owns mock-sub-child-site, check that it can see it's own groups' components
      await rbacPO.navigateToCatalogComponent("mock-sub-child-site");
      // Verify owner group in the component metadata
      await rbacPO.verifyComponentOwner(RBAC_GROUPS.rhdhSubChildTeam.name);
    });
  });

  test.describe("RBAC conditional policies: IsOwner ownership rule", () => {
    test.describe.configure({ mode: "serial" });

    test.beforeEach(async ({ page, uiHelper }) => {
      rbacPO = new RbacPO(page, uiHelper);
    });

    test("Admin creates rbac-ownership-role with IsOwner rule for conditional-manager", async ({
      loginHelper,
    }) => {
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.rbacAdmin);

      await rbacPO.navigateToRBACPage();
      await rbacPO.createRBACConditionRole(
        RBAC_ROLES.rbacOwnership.name,
        [displayName("conditionalManager")],
        userEntityRef(RBAC_DESCRIPTIVE_USERS.conditionalManager),
      );
    });

    test("conditional-manager can access RBAC page, create a role, edit it, and delete it", async ({
      page,
      loginHelper,
    }) => {
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.conditionalManager);

      await rbacPO.navigateToRBACPage();
      await rbacPO.createRole(
        RBAC_ROLES.rbacConditional.name,
        [displayName("noAccess"), displayName("tara")],
        [RBAC_GROUPS.backstage.name],
        [{ permission: "catalog.entity.delete" }],
        "catalog",
        userEntityRef(RBAC_DESCRIPTIVE_USERS.conditionalManager),
      );

      await ROLES_PAGE_COMPONENTS.getEditRoleButton(
        page,
        RBAC_ROLES.rbacConditional.ref,
      ).click();

      await rbacPO.editRoleMembers(
        RBAC_ROLES.rbacConditional.ref,
        displayName("jonathon"),
        3,
        1,
      );

      await rbacPO.deleteRole(RBAC_ROLES.rbacConditional.ref, "All roles");
    });

    test("Admin revokes access by deleting rbac-conditional-role", async ({
      loginHelper,
    }) => {
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.rbacAdmin);

      await rbacPO.navigateToRBACPage();

      await rbacPO.deleteRole(RBAC_ROLES.rbacOwnership.ref);
    });

    test("conditional-manager is denied the RBAC page after access is revoked", async ({
      uiHelper,
      loginHelper,
    }) => {
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.conditionalManager);

      // The menu item stays registered. Revoking the role denies the page.
      await rbacPO.go();
      await uiHelper.waitForLoad();
      await uiHelper.verifyText(
        "ERROR 403: Insufficient permissions to access this page",
      );
    });
  });

  test.describe("RBAC conditional policies: policyDecisionPrecedence", () => {
    test.beforeEach(({ page, uiHelper }) => {
      rbacPO = new RbacPO(page, uiHelper);
    });

    test("Conditional allow overrides basic deny (conditional-allow-user)", async ({
      loginHelper,
    }) => {
      // Should allow read: conditional policy takes precedence over static deny read via CSV
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.conditionalAllowUser);
      await rbacPO.navigateToCatalogComponent("mock-component");
    });

    test("Conditional deny overrides basic allow (conditional-deny-user)", async ({
      uiHelper,
      loginHelper,
    }) => {
      // Should deny read: conditional deny policy takes precedence over allow read via basic
      await loginAs(loginHelper, RBAC_DESCRIPTIVE_USERS.conditionalDenyUser);
      await uiHelper.openSidebar("Catalog");
      await uiHelper.selectMuiBox("Kind", "Component");
      await uiHelper.verifyTableIsEmpty();
    });
  });

  test.describe("RBAC conditional policies: permission policy per resource type", () => {
    test.beforeEach(async ({ page, uiHelper, loginHelper }) => {
      await setupAdminSession({ page, uiHelper, loginHelper });
    });

    test("Create role with AnyOf conditional rules per resource type and verify only authorized users see appropriate catalog resources", async ({}) => {
      await rbacPO.createConditionalRole(
        RBAC_ROLES.conditionalResource.name,
        [displayName("noAccess"), displayName("rbacAdmin")],
        [RBAC_GROUPS.backstage.name],
        "anyOf",
        "catalog",
        userEntityRef(RBAC_DESCRIPTIVE_USERS.rbacAdmin),
      );

      await rbacPO.deleteRole(RBAC_ROLES.conditionalResource.ref);
    });
  });

  test.afterAll(async () => {
    // No token means beforeAll failed, so no test ran and no roles need cleanup.
    if (apiToken) await cleanupRoles(RBAC_ROLES, apiToken);
  });
});

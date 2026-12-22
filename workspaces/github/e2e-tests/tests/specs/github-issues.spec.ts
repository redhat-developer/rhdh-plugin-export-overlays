import { expect, test } from "@red-hat-developer-hub/e2e-test-utils/test";
import {
  APIHelper,
  GITHUB_API_ENDPOINTS,
} from "@red-hat-developer-hub/e2e-test-utils/helpers";
import { WorkspacePaths } from "@red-hat-developer-hub/e2e-test-utils/utils";

interface GHIssue {
  pull_request: boolean; // eslint-disable-line @typescript-eslint/naming-convention
  title: string;
}

test.describe("Test github-issues", () => {
  test.skip(
    process.env.INSTALLATION_METHOD === "operator",
    "Operator default dynamic-plugins-root volume (2Gi) is too small for the current catalog-index plugins: install-dynamic-plugins fails with ENOSPC (operator-dynamic-plugins-root-enospc)",
  );

  test.beforeAll(async ({ rhdh }) => {
    await rhdh.configure({
      auth: "github",
      appConfig: `${WorkspacePaths.configDir}/github-issues/app-config-rhdh.yaml`,
      dynamicPlugins: `${WorkspacePaths.configDir}/github-issues/dynamic-plugins.yaml`,
    });
    await rhdh.deploy();
  });

  test("Verify that the Issues tab renders all the open github issues in the repository", async ({
    loginHelper,
    page,
    uiHelper,
  }) => {
    const component = "Red Hat Developer Hub";
    await loginHelper.loginAsGithubUser();

    await uiHelper.openSidebar("Catalog");
    await uiHelper.selectMuiBox("Kind", "Component");
    await uiHelper.clickLink(component);

    await page.getByRole("button", { name: "Log in" }).click();
    await loginHelper.checkAndReauthorizeGithubApp();
    await uiHelper.clickLink("GitHub Issues");

    const response = (await APIHelper.getGithubPaginatedRequest(
      GITHUB_API_ENDPOINTS.issues("open"),
    )) as GHIssue[];
    const openIssues = response.filter((issue) => !issue.pull_request);

    const issuesCountText = new RegExp(
      `All repositories \\(${openIssues.length} Issue.*\\)`,
    );
    await expect(page.getByText(issuesCountText)).toBeVisible();

    for (const issue of openIssues.slice(0, 5)) {
      await uiHelper.verifyText(issue.title.replace(/\s+/g, " "));
    }
  });
});

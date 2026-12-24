import { test } from "@red-hat-developer-hub/e2e-test-utils/test";
import { type CatalogPage } from "@red-hat-developer-hub/e2e-test-utils/pages";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import {
  createScorecardContext,
  deployRhdh,
  type AggregatedScorecardHelpers,
  type ScorecardHelpers,
} from "../utils/setup";
import {
  DEPENDABOT_METRICS,
  FILECHECK_METRICS,
  OPENSSF_METRICS,
  SCORECARD_METRICS,
} from "../utils/constants";

test.describe.serial("Scorecard Plugin Tests", () => {
  test.skip(
    process.env.INSTALLATION_METHOD === "operator",
    "Operator default dynamic-plugins-root volume (2Gi) is too small for the current catalog-index plugins: install-dynamic-plugins fails with ENOSPC (operator-dynamic-plugins-root-enospc)",
  );

  let context: BrowserContext | undefined;
  let page: Page;
  let catalog: CatalogPage;
  let scorecard: ScorecardHelpers;
  let aggregated: AggregatedScorecardHelpers;

  let initialGithubCount: number;
  let initialJiraCount: number;

  test.beforeAll(async ({ browser, rhdh }) => {
    await deployRhdh(rhdh, {
      dynamicPlugins: "tests/config/dynamic-plugins.yaml",
    });
    // Wait 2 minutes for deployment to stabilize before running tests
    await new Promise((resolve) => setTimeout(resolve, 2 * 60 * 1000));
    ({ context, page, catalog, scorecard, aggregated } =
      await createScorecardContext(browser, rhdh.rhdhUrl));
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("Setup aggregated scorecards on homepage", async () => {
    await scorecard.navigateToHome();

    await scorecard.addWidget("Scorecard", {
      aggregationId: "github.openPRs",
    });
    await scorecard.expectNoProgressBar();
    await scorecard.addWidget("Scorecard", {
      aggregationId: "jira.openIssues",
    });
    await scorecard.expectNoProgressBar();
    await scorecard.addWidget("Scorecard", {
      aggregationId: "openPrsWeightedKpi",
    });
    await scorecard.expectNoProgressBar();

    const [githubMetric, jiraMetric] = SCORECARD_METRICS;

    await scorecard.expectAggregatedScorecardVisible(githubMetric.title);
    await scorecard.expectAggregatedScorecardVisible(jiraMetric.title);
    await scorecard.expectAggregatedScorecardVisible(
      "GitHub open PRs (weighted health)",
    );

    initialGithubCount = await scorecard.getAggregatedScorecardEntityCount(
      githubMetric.title,
    );
    initialJiraCount = await scorecard.getAggregatedScorecardEntityCount(
      jiraMetric.title,
    );
  });

  test("Weighted status score card shows a percentage for GitHub open PRs", async () => {
    await scorecard.navigateToHome();
    await scorecard.expectNoProgressBar();

    // The setup test adds the generic Scorecard widget with `openPrsWeightedKpi` KPI ID.
    const card = page.getByTestId("scorecard-homepage-card-openPrsWeightedKpi");
    await expect(card).toBeVisible({ timeout: 90_000 });
    await expect(
      card.getByTestId("weighted-status-score-card-center-percent"),
    ).toHaveText(/^\d+(\.\d+)?%$/);
  });

  test.describe("Aggregated scorecard drill-down", () => {
    test.describe.configure({ retries: 1 });

    test("Aggregated scorecard (GitHub): info tooltips, drill-down, table UI", async () => {
      const [githubMetric] = SCORECARD_METRICS;
      await aggregated.runAggregatedScorecardDrilldownScenario(
        () => scorecard.navigateToHome(),
        githubMetric,
        "github.openPRs",
      );
    });

    test("Aggregated scorecard (Jira): no data found blocks drill-down", async () => {
      const [, jiraMetric] = SCORECARD_METRICS;
      await aggregated.runAggregatedScorecardNoDataHomepageScenario(
        () => scorecard.navigateToHome(),
        jiraMetric,
        "jira.openIssues",
        { skipIfHasDrilldown: true },
      );
    });
  });

  test.describe("Entity Scorecards", () => {
    test("Validate scorecard tabs for GitHub PRs and Jira tickets", async () => {
      await catalog.go();
      await catalog.goToByName("all-scorecards");
      await scorecard.openTab();

      for (const metric of SCORECARD_METRICS) {
        await scorecard.validateScorecardAriaFor(metric);
      }
    });

    test("Validate empty scorecard state", async () => {
      await catalog.go();
      await catalog.goToByName("no-scorecards");
      await scorecard.openTab();
      await scorecard.expectEmptyState();
    });

    test("Displays error state for unavailable data while rendering metrics", async () => {
      await catalog.go();
      await catalog.goToByName("unavailable-metric-service");
      await scorecard.openTab();

      const [githubMetric, jiraMetric] = SCORECARD_METRICS;

      await scorecard.expectScorecardVisible(githubMetric.title);
      await scorecard.expectScorecardVisible(jiraMetric.title);
      await scorecard.expectErrorHeading("Metric data unavailable");
      await scorecard.validateScorecardAriaFor(jiraMetric);
    });

    test("Validate only GitHub scorecard is displayed", async () => {
      await catalog.go();
      await catalog.goToByName("github-scorecard-only");
      await scorecard.openTab();

      const [githubMetric, jiraMetric] = SCORECARD_METRICS;

      await scorecard.expectScorecardVisible(githubMetric.title);
      await scorecard.expectScorecardHidden(jiraMetric.title);
      await scorecard.validateScorecardAriaFor(githubMetric);
    });

    test("Validate only Jira scorecard is displayed", async () => {
      await catalog.go();
      await catalog.goToByName("jira-scorecard-only");
      await scorecard.openTab();

      const [githubMetric, jiraMetric] = SCORECARD_METRICS;

      await scorecard.expectScorecardHidden(githubMetric.title);
      await scorecard.expectScorecardVisible(jiraMetric.title);
      await scorecard.validateScorecardAriaFor(jiraMetric);
    });

    test("Validate OpenSSF scorecards with disabled metrics excluded", async () => {
      await page.waitForTimeout(6000);
      await catalog.go();
      await catalog.goToByName("openssf-scorecard-only");
      await scorecard.openTab();

      const [githubMetric, jiraMetric] = SCORECARD_METRICS;

      await scorecard.expectScorecardHidden(githubMetric.title);
      await scorecard.expectScorecardHidden(jiraMetric.title);
      await scorecard.expectScorecardHidden(OPENSSF_METRICS.maintained.title);
      await scorecard.expectScorecardHidden(FILECHECK_METRICS.readme.title);
      await scorecard.expectScorecardHidden(FILECHECK_METRICS.license.title);

      for (const [, metric] of Object.entries(OPENSSF_METRICS).filter(
        ([key]) => key !== "maintained",
      )) {
        await scorecard.validateScorecardAriaFor(metric);
      }
    });

    test("Display error state for invalid threshold config while rendering metrics", async () => {
      await catalog.go();
      await catalog.goToByName("invalid-threshold");
      await scorecard.openTab();

      const [githubMetric, jiraMetric] = SCORECARD_METRICS;

      await scorecard.expectScorecardVisible(githubMetric.title);
      await scorecard.expectScorecardVisible(jiraMetric.title);
      await scorecard.expectErrorHeading("Invalid thresholds");
      await scorecard.validateScorecardAriaFor(jiraMetric);
    });

    test.describe("Dependabot scorecards", () => {
      test("Dependabot metrics appear when entity opts in", async () => {
        await catalog.go();
        await catalog.goToByName("dependabot-scorecard-only");
        await scorecard.openTab();
        await scorecard.expectNoProgressBar();

        for (const metric of DEPENDABOT_METRICS) {
          await scorecard.expectScorecardCardVisible(metric);
          await scorecard.validateScorecardAriaFor(metric);
        }
      });

      test("Dependabot metrics absent without github.com/dependabot opt-in", async () => {
        await catalog.go();
        await catalog.goToByName("no-scorecards");
        await scorecard.openTab();

        for (const metric of DEPENDABOT_METRICS) {
          await scorecard.expectScorecardHidden(metric.title);
        }
      });
    });

    test("Display custom severity keys with custom threshold expressions, colors and icon", async () => {
      await catalog.go();
      await catalog.goToByName("github-scorecard-only");
      await scorecard.openTab();

      const [githubMetric] = SCORECARD_METRICS;
      await scorecard.validateThresholdLegend(githubMetric);
      // TODO: StarIcon data-testid not present in NFS, verify SVG icon renders instead
      // await scorecard.expectScorecardValue(githubMetric.title, "StarIcon");
      const card = scorecard.getScorecardCard(githubMetric);
      await expect(card.locator("svg").first()).toBeVisible();
    });

    // Re-enable once https://issues.redhat.com/browse/RHIDP-12130 is fixed
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip("Validate scorecards on imported addon-test entity", async () => {
      await catalog.go();
      await catalog.goToByName("addon-test");
      await scorecard.openTab();

      const [githubMetric, jiraMetric] = SCORECARD_METRICS;

      await scorecard.expectScorecardVisible(githubMetric.title);
      await scorecard.expectScorecardVisible(jiraMetric.title);
    });
  });

  // Re-enable once https://issues.redhat.com/browse/RHIDP-12130 is fixed
  // eslint-disable-next-line playwright/no-skipped-test
  test.skip("Verify aggregated scorecard counts increased after import", async () => {
    await scorecard.navigateToHome();

    const [githubMetric, jiraMetric] = SCORECARD_METRICS;

    await scorecard.expectAggregatedScorecardEntityCountToBe(
      githubMetric.title,
      initialGithubCount + 1,
    );
    await scorecard.expectAggregatedScorecardEntityCountToBe(
      jiraMetric.title,
      initialJiraCount + 1,
    );
  });
});

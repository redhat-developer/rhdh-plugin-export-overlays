import type { Page } from "@playwright/test";
import { expect } from "@red-hat-developer-hub/e2e-test-utils/test";
import type { UIhelper } from "@red-hat-developer-hub/e2e-test-utils/helpers";
import { TABLE_SELECTORS } from "../constants/github-pull-requests";
import type { GitHubPR } from "../api/github-pull-requests";

// GitHub search sets no order for PRs created in the same second (e.g.
// backports opened together), so the test's query and the plugin's can
// order them differently. Any PR tied on created_at can take the slot.
function tiedPRs(prs: GitHubPR[], index: number): GitHubPR[] {
  const { createdAt } = prs[index];
  return prs.filter((pr) => pr.createdAt === createdAt);
}

function describePRs(prs: GitHubPR[]): string {
  return prs.map((pr) => `#${pr.number} "${pr.title}"`).join(", ");
}

export class PullRequestsPage {
  constructor(
    private readonly page: Page,
    private readonly uiHelper: UIhelper,
  ) {}

  // The ID column ("#<number>") precedes the title, so the first "#<digits>"
  // in a row's text is its PR number.
  private async renderedPRNumbers(): Promise<number[]> {
    const rowTexts = await this.page
      .locator(TABLE_SELECTORS.rows)
      .allInnerTexts();
    return rowTexts.flatMap((text) => {
      const match = /#(\d+)/.exec(text);
      return match ? [Number(match[1])] : [];
    });
  }

  async verifyPRRows(
    prs: GitHubPR[],
    startRow: number,
    endRow: number,
  ): Promise<void> {
    await expect(async () => {
      const rendered = await this.renderedPRNumbers();
      for (let i = startRow; i < endRow; i++) {
        const candidates = tiedPRs(prs, i);
        expect(
          candidates.some((pr) => rendered.includes(pr.number)),
          `PR ${i}: expected one of ${describePRs(candidates)} in rendered rows [${rendered.map((n) => `#${n}`).join(", ")}]`,
        ).toBe(true);
      }
    }).toPass({ timeout: 15_000 });
  }

  async selectRowsPerPage(rows: number): Promise<void> {
    await this.page.locator(TABLE_SELECTORS.pageSelectBox).click();
    await this.page
      .locator(`ul[role="listbox"] li[data-value="${rows}"]`)
      .click();
  }

  async verifyPRRowsPerPage(rows: number, allPRs: GitHubPR[]): Promise<void> {
    await this.selectRowsPerPage(rows);
    await this.uiHelper.waitForLoad();

    await this.verifyPRRows(allPRs, rows - 1, rows);
    // A PR tied with the last row may legitimately be rendered in its place
    if (allPRs[rows].createdAt !== allPRs[rows - 1].createdAt) {
      await this.uiHelper.verifyLink(allPRs[rows].number.toString(), {
        exact: false,
        notVisible: true,
      });
    }

    const tableRows = this.page.locator(TABLE_SELECTORS.rows);
    await expect(tableRows).toHaveCount(rows);
  }
}

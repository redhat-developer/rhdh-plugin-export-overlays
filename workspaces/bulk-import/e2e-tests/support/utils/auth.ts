import {
  LoginHelper,
  UIhelper,
} from "@red-hat-developer-hub/e2e-test-utils/helpers";
import { expect, Page } from "@red-hat-developer-hub/e2e-test-utils/test";
import {
  BULK_IMPORT_HEADING,
  BULK_IMPORT_ROUTE,
  LOGIN_REQUIRED_DIALOG_NAME,
  LOGIN_REQUIRED_LOG_IN_BUTTON,
} from "../constants/bulk-import-selectors";

/** Text GitHub shows on its HTTP 429 page in the OAuth popup. */
const GITHUB_RATE_LIMIT_TEXT =
  /exceeded a secondary rate limit|too many requests/i;
const GITHUB_OAUTH_AUTHORIZE_BUTTON = "button.js-oauth-authorize-btn";
const GITHUB_RATE_LIMIT_BACKOFF_MS = 60_000;
const GITHUB_OAUTH_MAX_ATTEMPTS = 2;
const SIGN_IN_PAGE_HEADING = "Select a sign-in method";

/** GitHub sign-in + Bulk import navigation for plugin tests. */
export async function signInForBulkImportTests(
  page: Page,
  loginHelper: LoginHelper,
  uiHelper: UIhelper,
): Promise<void> {
  await loginAsGithubUserWithRateLimitRetry(page, loginHelper);
  await uiHelper.openSidebar(BULK_IMPORT_HEADING);
  await dismissBulkImportLoginDialogIfPresent(page);
  await uiHelper.verifyHeading(BULK_IMPORT_HEADING);
}

export async function signInAsGuestForPermissionTest(
  page: Page,
  loginHelper: LoginHelper,
): Promise<void> {
  await loginHelper.loginAsGuest();
  // Guests without bulk.import may not get a sidebar item — open the route directly.
  await page.goto(BULK_IMPORT_ROUTE);
}

/**
 * `loginAsGithubUser()` returns without checking that sign-in finished. When
 * GitHub throttles the OAuth popup, the page stays on the sign-in screen and
 * the failure only shows up later as an unrelated locator timeout. Check right
 * away, back off once, then fail with an error that names the likely cause.
 */
async function loginAsGithubUserWithRateLimitRetry(
  page: Page,
  loginHelper: LoginHelper,
): Promise<void> {
  const signInHeading = page
    .getByRole("heading", { name: SIGN_IN_PAGE_HEADING })
    .first();

  for (let attempt = 1; attempt <= GITHUB_OAUTH_MAX_ATTEMPTS; attempt++) {
    await loginHelper.loginAsGithubUser();
    const signedIn = await signInHeading
      .waitFor({ state: "hidden", timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
    if (signedIn) {
      return;
    }
    if (attempt < GITHUB_OAUTH_MAX_ATTEMPTS) {
      console.warn(
        `[auth] GitHub sign-in did not complete (attempt ${attempt}); possible GitHub secondary rate limit, retrying in ${GITHUB_RATE_LIMIT_BACKOFF_MS / 1000}s`,
      );
      await closeSecondaryPages(page);
      await page.waitForTimeout(GITHUB_RATE_LIMIT_BACKOFF_MS);
    }
  }

  throw new Error(
    `GitHub sign-in did not complete after ${GITHUB_OAUTH_MAX_ATTEMPTS} attempts: still on "${SIGN_IN_PAGE_HEADING}" (likely GitHub secondary rate limit, HTTP 429)`,
  );
}

/** Close leftover OAuth popups before retrying the sign-in. */
async function closeSecondaryPages(page: Page): Promise<void> {
  for (const other of page.context().pages()) {
    if (other !== page && !other.isClosed()) {
      await other.close().catch(() => undefined);
    }
  }
}

type GitHubPopupOutcome = "closed" | "authorize" | "rate-limited" | "open";

/**
 * Wait for the GitHub OAuth popup to settle. It closes on its own when the app
 * is already authorized, shows the "Authorize" button when it needs consent,
 * or shows GitHub's secondary rate limit (HTTP 429) page.
 */
export async function waitForGitHubPopupOrRateLimit(
  popup: Page,
  timeout = 10_000,
): Promise<GitHubPopupOutcome> {
  if (popup.isClosed()) {
    return "closed";
  }
  await popup.waitForLoadState().catch(() => undefined);
  return Promise.any<GitHubPopupOutcome>([
    popup.waitForEvent("close", { timeout }).then(() => "closed" as const),
    popup
      .locator(GITHUB_OAUTH_AUTHORIZE_BUTTON)
      .waitFor({ state: "visible", timeout })
      .then(() => "authorize" as const),
    popup
      .getByText(GITHUB_RATE_LIMIT_TEXT)
      .first()
      .waitFor({ state: "visible", timeout })
      .then(() => "rate-limited" as const),
  ]).catch(() => (popup.isClosed() ? "closed" : "open"));
}

/**
 * Bulk Import shows "Login Required" after the page content paints. Wait for the
 * dialog (do not use a one-shot isVisible right after the page marker).
 */
export async function dismissBulkImportLoginDialogIfPresent(
  page: Page,
): Promise<void> {
  const loginDialog = page.getByRole("dialog", {
    name: LOGIN_REQUIRED_DIALOG_NAME,
  });

  const appeared = await loginDialog
    .waitFor({ state: "visible", timeout: 8_000 })
    .then(() => true)
    .catch(() => false);

  if (!appeared) {
    return;
  }

  const logInButton = loginDialog.getByRole("button", {
    name: LOGIN_REQUIRED_LOG_IN_BUTTON,
  });

  for (let attempt = 1; ; attempt++) {
    await expect(logInButton).toBeVisible({ timeout: 10_000 });
    const popup = await Promise.all([
      page.waitForEvent("popup", { timeout: 15_000 }),
      logInButton.click(),
    ])
      .then(([p]) => p)
      .catch(() => null);
    if (!popup) {
      break;
    }

    const outcome = await waitForGitHubPopupOrRateLimit(popup);
    if (outcome === "authorize") {
      const authorizeButton = popup.locator(GITHUB_OAUTH_AUTHORIZE_BUTTON);
      // GitHub keeps the button disabled until the page has been interacted with.
      await popup.locator("body").click();
      await authorizeButton.click();
    }
    if (outcome !== "rate-limited") {
      break;
    }

    await popup.close().catch(() => undefined);
    if (attempt >= GITHUB_OAUTH_MAX_ATTEMPTS) {
      throw new Error(
        "GitHub secondary rate limit (HTTP 429) during bulk-import OAuth re-authorization",
      );
    }
    console.warn(
      `[auth] GitHub secondary rate limit in the bulk-import OAuth popup (attempt ${attempt}); retrying in ${GITHUB_RATE_LIMIT_BACKOFF_MS / 1000}s`,
    );
    await page.waitForTimeout(GITHUB_RATE_LIMIT_BACKOFF_MS);
  }

  await expect(loginDialog).toBeHidden({ timeout: 60_000 });
}

/** GitHub sign-in + Create page navigation for scaffolder template tests. */
export async function signInForScaffolderTemplateTests(
  page: Page,
  loginHelper: LoginHelper,
  uiHelper: UIhelper,
): Promise<void> {
  await loginAsGithubUserWithRateLimitRetry(page, loginHelper);
  await uiHelper.goToPageUrl("/create");
  await uiHelper.verifyHeading("Create");
}

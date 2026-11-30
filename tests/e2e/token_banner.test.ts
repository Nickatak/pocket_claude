/**
 * The token-expiry banner: the only warning before every prompt starts
 * failing. The server's expiry date is set per test through the
 * tokenExpiresAt option.
 */

import { test, expect, openApp, ui } from "./fixtures";

const DAY_MS = 24 * 60 * 60 * 1000;
const fromNow = (ms: number) => new Date(Date.now() + ms);

/** The date as the page shows it, in the browser's locale. */
function shownDate(page: import("@playwright/test").Page, date: Date): Promise<string> {
  return page.evaluate((iso) => new Date(iso).toLocaleDateString(), date.toISOString());
}

test.describe("inside the warning window", () => {
  const expiresAt = fromNow(10 * DAY_MS - 60_000);

  test.use({ tokenExpiresAt: expiresAt });

  test("the banner shows the days left and the date", async ({ page, app }) => {
    await openApp(page, app);

    await expect(ui(page).banner).toBeVisible();
    await expect(ui(page).banner).toHaveText(`Claude token expires in 10 days (${await shownDate(page, expiresAt)}). Mint a new one with claude setup-token.`);
    await expect(ui(page).banner).not.toHaveClass(/expired/);
  });
});

test.describe("on the last day", () => {
  const expiresAt = fromNow(12 * 60 * 60 * 1000);

  test.use({ tokenExpiresAt: expiresAt });

  test("the banner says 1 day, not 1 days", async ({ page, app }) => {
    await openApp(page, app);

    await expect(ui(page).banner).toHaveText(`Claude token expires in 1 day (${await shownDate(page, expiresAt)}). Mint a new one with claude setup-token.`);
  });
});

test.describe("after expiry", () => {
  const expiresAt = fromNow(-DAY_MS);

  test.use({ tokenExpiresAt: expiresAt });

  test("the banner says it expired, marked as expired", async ({ page, app }) => {
    await openApp(page, app);

    await expect(ui(page).banner).toHaveText(`Claude token expired on ${await shownDate(page, expiresAt)}. Prompts will fail until it is replaced.`);
    await expect(ui(page).banner).toHaveClass(/expired/);
  });
});

test.describe("well before expiry", () => {
  test.use({ tokenExpiresAt: fromNow(90 * DAY_MS) });

  test("there is no banner", async ({ page, app }) => {
    const tokenCheck = page.waitForResponse("**/api/token-expiry");

    await openApp(page, app);
    await tokenCheck;

    await expect(ui(page).banner).toBeHidden();
  });
});

test("with no expiry configured there is no banner", async ({ page, app }) => {
  const tokenCheck = page.waitForResponse("**/api/token-expiry");

  await openApp(page, app);
  await tokenCheck;

  await expect(ui(page).banner).toBeHidden();
});

test("a failed expiry check leaves the page working", async ({ page, app }) => {
  await page.route("**/api/token-expiry", (route) => route.abort());
  await openApp(page, app);

  await expect(ui(page).banner).toBeHidden();

  await ui(page).input.fill("still works");
  await ui(page).send.click();

  expect((await app.sdk.nextPrompt()).prompt).toBe("still works");
});

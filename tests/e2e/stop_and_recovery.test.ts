/**
 * Stopping a reply, and catching up when the page missed the event that
 * ended one: the event stream dropping and reconnecting, or the phone
 * bringing the app back to the foreground.
 *
 * Both catch-up cases are staged with stopOrphanedRuns(), which ends the
 * running reply in the database without sending an event, as a server
 * restart does.
 */

import * as repository from "../../src/db/repository";
import { test, expect, openApp, ui } from "./fixtures";

test("Stop ends a running reply, which then shows as stopped", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("a long task");
  await ui(page).send.click();
  await app.sdk.nextPrompt();

  await ui(page).stop.click();

  await expect(page.locator(".message.assistant.stopped")).toHaveText("(stopped)");
  await expect(ui(page).send).toBeVisible();
  await expect(ui(page).stop).toBeHidden();

  const [conversation] = await repository.listConversations();

  expect(conversation.status).toBe("stopped");
});

test("a send after stopping the first reply resumes the session that first prompt started", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("remember the word OSPREY");
  await ui(page).send.click();

  const first = await app.sdk.nextPrompt();

  await ui(page).stop.click();
  await expect(page.locator(".message.assistant.stopped")).toHaveText("(stopped)");

  await ui(page).input.fill("what was the word?");
  await ui(page).send.click();

  const second = await app.sdk.nextPrompt();

  expect(first.options.sessionId).toEqual(expect.any(String));
  expect(second.options.resume).toBe(first.options.sessionId);
});

test("when the event stream reconnects, a reply still shown as running is re-read", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("a long task");
  await ui(page).send.click();
  await app.sdk.nextPrompt();

  await expect(ui(page).stop).toBeVisible();

  await repository.stopOrphanedRuns();
  app.dropConnections();

  // EventSource waits a few seconds before reconnecting.
  await expect(page.locator(".message.assistant.stopped")).toHaveText(repository.ORPHANED_RUN_CONTENT, { timeout: 15_000 });
  await expect(ui(page).send).toBeVisible();
});

test("coming back to the app re-reads a reply still shown as running", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("a long task");
  await ui(page).send.click();
  await app.sdk.nextPrompt();

  await expect(ui(page).stop).toBeVisible();

  await repository.stopOrphanedRuns();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

  await expect(page.locator(".message.assistant.stopped")).toHaveText(repository.ORPHANED_RUN_CONTENT);
});

test("coming back to the app re-checks the token, and re-reads nothing when no reply is running", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("a question");
  await ui(page).send.click();
  (await app.sdk.nextPrompt()).reply("an answer");

  await expect(page.locator(".message.assistant.complete")).toHaveText("an answer");

  const messageReads: string[] = [];

  page.on("request", (request) => {
    if (request.url().endsWith("/messages") && request.method() === "GET") messageReads.push(request.url());
  });

  const tokenCheck = page.waitForResponse("**/api/token-expiry");

  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await tokenCheck;

  expect(messageReads).toEqual([]);
});

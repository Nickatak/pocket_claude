/**
 * Moving between conversations: the sidebar list and New Chat.
 */

import * as repository from "../../src/db/repository";
import { test, expect, openApp, seedConversation, ui } from "./fixtures";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

test("the sidebar lists conversations newest first, titles as text, and marks the open one", async ({ page, app }) => {
  const older = await seedConversation({ title: "an older conversation", updatedAt: minutesAgo(30) });

  await seedConversation({ title: '<img src="x" onerror="window.injected = true">', updatedAt: minutesAgo(20) });
  await seedConversation({ title: null, updatedAt: minutesAgo(10) });

  await openApp(page, app, older);
  await ui(page).sidebarOpen.click();

  await expect(ui(page).sidebar).toBeVisible();

  await expect(page.locator(".conv-item .conv-title")).toHaveText([
    "Untitled",
    '<img src="x" onerror="window.injected = true">',
    "an older conversation",
  ]);

  await expect(page.locator(".conv-item img")).toHaveCount(0);
  await expect(page.locator(".conv-item.active .conv-title")).toHaveText("an older conversation");
});

test("tapping a conversation in the sidebar opens it and closes the sidebar", async ({ page, app }) => {
  const first = await seedConversation({
    title: "first",
    updatedAt: minutesAgo(20),
    messages: [{ role: "user", content: "in the first" }],
  });

  const second = await seedConversation({
    title: "second",
    updatedAt: minutesAgo(10),
    messages: [{ role: "user", content: "in the second" }],
  });

  await openApp(page, app, first);

  await expect(ui(page).messages).toHaveText(["in the first"]);

  await ui(page).sidebarOpen.click();
  await ui(page).conversationItems.filter({ hasText: "second" }).click();

  await expect(ui(page).sidebar).toBeHidden();
  await expect(ui(page).messages).toHaveText(["in the second"]);
  expect(await page.evaluate(() => localStorage.getItem("rc_conversation_id"))).toBe(second);
});

test("the sidebar's close button closes it", async ({ page, app }) => {
  await openApp(page, app);
  await ui(page).sidebarOpen.click();

  await expect(ui(page).sidebar).toBeVisible();

  await ui(page).sidebarClose.click();

  await expect(ui(page).sidebar).toBeHidden();
});

test("New Chat clears the chat and forgets the conversation, and the next send starts a new one", async ({ page, app }) => {
  const existing = await seedConversation({
    title: "existing",
    messages: [
      { role: "user", content: "an old question" },
      { role: "assistant", content: "an old answer" },
    ],
  });

  await openApp(page, app, existing);

  await expect(ui(page).messages).toHaveCount(2);

  await ui(page).newChat.click();

  await expect(ui(page).messages).toHaveCount(0);
  await expect(ui(page).input).toBeFocused();

  await page.reload();

  await expect(ui(page).messages).toHaveCount(0);

  await ui(page).input.fill("a fresh start");
  await ui(page).send.click();
  await app.sdk.nextPrompt();

  await expect(ui(page).userMessages).toHaveText(["a fresh start"]);
  expect(await repository.listConversations()).toHaveLength(2);
});

test("a slow load of one conversation is not drawn after another has been opened", async ({ page, app }) => {
  const first = await seedConversation({
    title: "first",
    updatedAt: minutesAgo(20),
    messages: [{ role: "user", content: "in the first" }],
  });

  await seedConversation({
    title: "second",
    updatedAt: minutesAgo(10),
    messages: [{ role: "user", content: "in the second" }],
  });

  let releaseFirst: () => void = () => {};

  const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));

  await page.route(`**/api/conversations/${first}/messages`, async (route) => {
    await firstHeld;
    await route.continue();
  });

  await openApp(page, app, first);
  await ui(page).sidebarOpen.click();
  await ui(page).conversationItems.filter({ hasText: "second" }).click();

  await expect(ui(page).messages).toHaveText(["in the second"]);

  const firstLoaded = page.waitForResponse(`**/api/conversations/${first}/messages`);

  releaseFirst();
  await firstLoaded;

  await expect(ui(page).messages).toHaveText(["in the second"]);
});

test("a slow load is not drawn into a New Chat started while it was in flight", async ({ page, app }) => {
  const existing = await seedConversation({ title: "existing", messages: [{ role: "user", content: "an old question" }] });

  let releaseLoad: () => void = () => {};

  const loadHeld = new Promise<void>((resolve) => (releaseLoad = resolve));

  await page.route(`**/api/conversations/${existing}/messages`, async (route) => {
    await loadHeld;
    await route.continue();
  });

  await openApp(page, app, existing);
  await ui(page).newChat.click();

  const loaded = page.waitForResponse(`**/api/conversations/${existing}/messages`);

  releaseLoad();
  await loaded;

  await expect(ui(page).messages).toHaveCount(0);
});

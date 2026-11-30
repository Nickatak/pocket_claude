/**
 * What the page shows when it opens: an empty chat, or the conversation it
 * remembered, rendered from the database, with replies still running
 * filled in live.
 */

import { test, expect, openApp, seedConversation, ui } from "./fixtures";

test("a first visit shows an empty chat with Send ready and Stop hidden", async ({ page, app }) => {
  await openApp(page, app);

  await expect(ui(page).messages).toHaveCount(0);
  await expect(ui(page).send).toBeVisible();
  await expect(ui(page).stop).toBeHidden();
});

test("the remembered conversation opens with its messages in order", async ({ page, app }) => {
  const conversationId = await seedConversation({
    title: "a conversation",
    messages: [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
    ],
  });

  await openApp(page, app, conversationId);

  await expect(ui(page).messages).toHaveText(["first question", "first answer", "second question", "second answer"]);
  await expect(ui(page).send).toBeVisible();
});

test("a reply still running when the page opens shows Thinking, then fills in live", async ({ page, app }) => {
  const { conversationId } = await app.processManager.runPrompt(undefined, "a slow question");
  const prompt = await app.sdk.nextPrompt();

  await openApp(page, app, conversationId);

  await expect(ui(page).assistantMessages).toHaveText(["Thinking"]);
  await expect(ui(page).stop).toBeVisible();
  await expect(ui(page).send).toBeHidden();

  prompt.reply("the slow answer");

  await expect(page.locator(".message.assistant.complete")).toHaveText("the slow answer");
  await expect(ui(page).send).toBeVisible();
  await expect(ui(page).stop).toBeHidden();
});

test("user text is shown as typed, never as HTML", async ({ page, app }) => {
  const conversationId = await seedConversation({
    title: "html",
    messages: [{ role: "user", content: "<b>not bold</b> and **not markdown**" }],
  });

  await openApp(page, app, conversationId);

  await expect(ui(page).userMessages).toHaveText("<b>not bold</b> and **not markdown**");
  await expect(page.locator(".message.user b, .message.user strong")).toHaveCount(0);
});

test("assistant replies are rendered as markdown", async ({ page, app }) => {
  const conversationId = await seedConversation({
    title: "markdown",
    messages: [
      { role: "user", content: "format something" },
      { role: "assistant", content: "# Title\n\nSome **bold** text.\n\n- one\n- two\n\n`inline code`" },
    ],
  });

  await openApp(page, app, conversationId);

  const reply = page.locator(".message.assistant.complete");

  await expect(reply.locator("h1")).toHaveText("Title");
  await expect(reply.locator("strong")).toHaveText("bold");
  await expect(reply.locator("li")).toHaveText(["one", "two"]);
  await expect(reply.locator("code")).toHaveText("inline code");
});

test("stopped and failed replies carry their status, and their text", async ({ page, app }) => {
  const conversationId = await seedConversation({
    title: "statuses",
    messages: [
      { role: "user", content: "one" },
      { role: "assistant", status: "stopped", content: "(stopped)" },
      { role: "user", content: "two" },
      { role: "assistant", status: "error", content: "Error: the API failed" },
    ],
  });

  await openApp(page, app, conversationId);

  await expect(page.locator(".message.assistant.stopped")).toHaveText("(stopped)");
  await expect(page.locator(".message.assistant.error")).toHaveText("Error: the API failed");
});

test("script in a reply does not run, and javascript: links are removed", async ({ page, app }) => {
  const conversationId = await seedConversation({
    title: "hostile reply",
    messages: [
      { role: "user", content: "fetch that page" },
      {
        role: "assistant",
        content: '<img src="x" onerror="window.injected = true">\n\n[a link](javascript:window.injected=true)',
      },
    ],
  });

  await openApp(page, app, conversationId);

  const reply = page.locator(".message.assistant.complete");

  await expect(reply.locator("a")).toHaveText("a link");
  await expect(reply.locator("a")).not.toHaveAttribute("href", /javascript:/);
  await expect(reply.locator("img")).not.toHaveAttribute("onerror", /.*/);
  expect(await page.evaluate(() => (window as unknown as { injected?: boolean }).injected)).toBeUndefined();
});

test("a remembered conversation that fails to load shows the server's reason as an error bubble", async ({ page, app }) => {
  await openApp(page, app, "not-a-uuid");

  await expect(page.locator(".message.assistant.error")).toHaveText("Error loading conversation: Conversation not found: not-a-uuid");
});

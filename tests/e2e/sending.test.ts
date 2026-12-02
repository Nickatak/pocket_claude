/**
 * Typing and sending: where a prompt goes, what the page shows while it
 * runs and when its reply arrives, and the guards against sending twice or
 * sending nothing.
 */

import { randomUUID } from "crypto";
import * as repository from "../../src/db/repository";
import { emit } from "../../src/sse/emitter";
import { test, expect, openApp, ui } from "./fixtures";

test("the first send starts a conversation, shows Thinking, and the reply replaces it", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("What is 2+2?");
  await ui(page).send.click();

  await expect(ui(page).messages).toHaveText(["What is 2+2?", "Thinking"]);
  await expect(ui(page).stop).toBeVisible();
  await expect(ui(page).send).toBeHidden();

  const prompt = await app.sdk.nextPrompt();

  expect(prompt.prompt).toBe("What is 2+2?");

  const [conversation] = await repository.listConversations();

  expect(conversation.title).toBe("What is 2+2?");
  expect(await page.evaluate(() => localStorage.getItem("rc_conversation_id"))).toBe(conversation.id);

  prompt.reply("4");

  await expect(ui(page).messages).toHaveText(["What is 2+2?", "4"]);
  await expect(page.locator(".message.assistant.complete")).toHaveText("4");
  await expect(ui(page).send).toBeVisible();
  await expect(ui(page).stop).toBeHidden();

  // The conversation is remembered across a reload.
  await page.reload();

  await expect(ui(page).messages).toHaveText(["What is 2+2?", "4"]);
});

test("the first send starts the conversation's session under its stored ID, and a later send resumes it", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("What is 2+2?");
  await ui(page).send.click();

  const first = await app.sdk.nextPrompt();
  const [conversation] = await repository.listConversations();

  expect(first.options.sessionId).toBe(conversation.sessionId);
  expect(first.options.resume).toBeUndefined();

  first.reply("4");

  await expect(page.locator(".message.assistant.complete")).toHaveText("4");

  await ui(page).input.fill("And 3+3?");
  await ui(page).send.click();

  const second = await app.sdk.nextPrompt();

  expect(second.prompt).toBe("And 3+3?");
  expect(second.options.resume).toBe(conversation.sessionId);
  expect(second.options.sessionId).toBeUndefined();

  second.reply("6");

  await expect(ui(page).messages).toHaveText(["What is 2+2?", "4", "And 3+3?", "6"]);
  expect(await repository.listConversations()).toHaveLength(1);
});

test("a send of only whitespace does nothing", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("   \n  ");
  await ui(page).send.click();

  // The next real send is the first prompt the SDK sees.
  await ui(page).input.fill("a real prompt");
  await ui(page).send.click();

  expect((await app.sdk.nextPrompt()).prompt).toBe("a real prompt");
  await expect(ui(page).userMessages).toHaveText(["a real prompt"]);
});

test("nothing is sent while a reply is running, and the typed text is kept", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("first");
  await ui(page).send.click();

  const first = await app.sdk.nextPrompt();

  await expect(ui(page).stop).toBeVisible();

  await ui(page).input.fill("second");
  await ui(page).input.press("Control+Enter");

  await expect(ui(page).input).toHaveValue("second");

  first.reply("first answer");

  await expect(ui(page).send).toBeVisible();

  await ui(page).send.click();

  expect((await app.sdk.nextPrompt()).prompt).toBe("second");
  expect(app.sdk.count).toBe(2);
});

test("the input clears before the request goes out, so a second tap has nothing to send, and the draft is kept until the server accepts", async ({ page, app }) => {
  await openApp(page, app);

  let releaseRequest: () => void = () => {};

  const requestHeld = new Promise<void>((resolve) => (releaseRequest = resolve));

  await page.route("**/api/conversations/new/messages", async (route) => {
    await requestHeld;
    await route.continue();
  });

  await ui(page).input.fill("only once");
  await ui(page).send.click();

  await expect(ui(page).input).toHaveValue("");
  expect(await page.evaluate(() => sessionStorage.getItem("rc_draft"))).toBe("only once");

  // A second tap while the first request is in flight.
  await ui(page).send.click();

  releaseRequest();

  expect((await app.sdk.nextPrompt()).prompt).toBe("only once");
  await expect(ui(page).userMessages).toHaveText(["only once"]);
  expect(app.sdk.count).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem("rc_draft"))).toBeNull();
});

test("a send the server rejects shows its reason and puts the prompt back in the input", async ({ page, app }) => {
  const missingConversation = randomUUID();

  // A conversation the phone remembers but the database doesn't have.
  await openApp(page, app, missingConversation);

  await ui(page).input.fill("hello");
  await ui(page).send.click();

  await expect(page.locator(".message.assistant.error")).toHaveText(`Error: Conversation not found: ${missingConversation}`);
  await expect(ui(page).send).toBeVisible();
  await expect(ui(page).input).toHaveValue("hello");
  expect(await page.evaluate(() => sessionStorage.getItem("rc_draft"))).toBe("hello");
});

test("a send that never reaches the server puts the prompt back in the input", async ({ page, app }) => {
  await openApp(page, app);

  await page.route("**/api/conversations/new/messages", (route) => route.abort("internetdisconnected"));

  await ui(page).input.fill("a long prompt typed on the train");
  await ui(page).send.click();

  await expect(page.locator(".message.assistant.error")).toBeVisible();
  await expect(ui(page).input).toHaveValue("a long prompt typed on the train");
  expect(app.sdk.count).toBe(0);
});

test("a send the server accepted is not put back when the reload after it fails", async ({ page, app }) => {
  await openApp(page, app);

  await page.route("**/api/conversations/*/messages", (route) =>
    route.request().method() === "GET" ? route.abort("internetdisconnected") : route.continue(),
  );

  await ui(page).input.fill("sent once");
  await ui(page).send.click();

  expect((await app.sdk.nextPrompt()).prompt).toBe("sent once");

  await expect(page.locator(".message.assistant.error")).toContainText("Sent, but the conversation could not be reloaded");
  await expect(ui(page).input).toHaveValue("");
  expect(await page.evaluate(() => sessionStorage.getItem("rc_draft"))).toBeNull();
});

test("a second event for a reply already shown changes nothing", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("first");
  await ui(page).send.click();
  (await app.sdk.nextPrompt()).reply("first answer");

  await expect(page.locator(".message.assistant.complete")).toHaveText("first answer");

  await ui(page).input.fill("second");
  await ui(page).send.click();

  const second = await app.sdk.nextPrompt();
  const [conversation] = await repository.listConversations();
  const firstReply = (await repository.getMessages(conversation.id)).find((message) => message.role === "assistant");

  await expect(ui(page).stop).toBeVisible();

  // Events arrive in order on one stream, so the duplicate is handled
  // before the second reply appears.
  emit(conversation.id, { type: "message_transition", messageId: firstReply!.id, status: "error", content: "a late duplicate" });
  second.reply("second answer");

  await expect(ui(page).assistantMessages).toHaveText(["first answer", "second answer"]);
  await expect(page.locator(".message.assistant.error")).toHaveCount(0);
});

test("Ctrl+Enter sends, and plain Enter adds a new line", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.click();
  await page.keyboard.type("line one");
  await page.keyboard.press("Enter");
  await page.keyboard.type("line two");

  await expect(ui(page).input).toHaveValue("line one\nline two");

  await page.keyboard.press("Control+Enter");

  expect((await app.sdk.nextPrompt()).prompt).toBe("line one\nline two");
});

test("an unsent draft survives a reload, and is gone once sent", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("half-written thought");
  await page.reload();

  await expect(ui(page).input).toHaveValue("half-written thought");

  await ui(page).send.click();
  await app.sdk.nextPrompt();
  await expect(ui(page).userMessages).toHaveText(["half-written thought"]);

  await page.reload();

  await expect(ui(page).input).toHaveValue("");
});

test("the input grows with a multi-line draft, up to 120px", async ({ page, app }) => {
  await openApp(page, app);

  const height = async () => (await ui(page).input.boundingBox())!.height;
  const oneLine = await height();

  await ui(page).input.fill("one\ntwo\nthree");

  const threeLines = await height();

  expect(threeLines).toBeGreaterThan(oneLine);

  await ui(page).input.fill(Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"));

  expect(await height()).toBe(120);
});

test("a draft shorter than the cap shows all its text, with nothing to scroll", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill("one\ntwo\nthree");

  const box = await ui(page).input.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    overflowY: getComputedStyle(el).overflowY,
  }));

  expect(box.scrollHeight).toBeLessThanOrEqual(box.clientHeight);
  expect(box.overflowY).toBe("hidden");
});

test("a draft taller than the cap can be scrolled back to its start", async ({ page, app }) => {
  await openApp(page, app);

  await ui(page).input.fill(Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"));
  await ui(page).input.evaluate((el) => { el.scrollTop = el.scrollHeight; });

  const bottom = await ui(page).input.evaluate((el) => el.scrollTop);

  expect(bottom).toBeGreaterThan(0);

  await ui(page).input.hover();
  await page.mouse.wheel(0, -bottom);

  await expect.poll(() => ui(page).input.evaluate((el) => el.scrollTop)).toBe(0);
});

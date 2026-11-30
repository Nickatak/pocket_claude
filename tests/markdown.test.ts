/**
 * Tests for renderMarkdown() in public/markdown.js, the only path by which
 * an assistant reply becomes HTML on the phone.
 *
 * A reply can carry text from any page the agent fetched, so what this
 * function lets through is what can run in the PWA, which can call the API
 * that runs prompts with bypassPermissions. These tests run the real file in
 * a simulated browser page (jsdom), with the same marked and DOMPurify
 * builds the server sends the phone from node_modules.
 */

import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { join } from "path";
import { JSDOM } from "jsdom";

const ROOT = join(__dirname, "..");

const SCRIPTS = [
  join(ROOT, "node_modules", "marked", "marked.min.js"),
  join(ROOT, "node_modules", "dompurify", "dist", "purify.min.js"),
  join(ROOT, "public", "markdown.js"),
];

interface PageWindow {
  document: Document;
  renderMarkdown: (text: string) => string;
}

let page: PageWindow;

/**
 * Renders markdown and parses the result back into elements, so each test
 * asserts on the structure the phone would display rather than on how the
 * HTML string happens to be spelled.
 */
function render(markdown: string): HTMLElement {
  const container = page.document.createElement("div");

  container.innerHTML = page.renderMarkdown(markdown);

  return container;
}

before(() => {
  // The scripts run in the page's own global scope, in the order
  // index.html loads them, just as the browser would run them.
  const dom = new JSDOM("<!DOCTYPE html><body></body>", { runScripts: "outside-only" });

  for (const script of SCRIPTS) {
    dom.window.eval(readFileSync(script, "utf-8"));
  }

  page = dom.window as unknown as PageWindow;
});

describe("renderMarkdown", () => {
  it("removes script elements", () => {
    const output = render("before <script>window.pwned = true</script> after");

    assert.equal(output.querySelectorAll("script").length, 0);
    assert.match(output.textContent ?? "", /before/);
    assert.match(output.textContent ?? "", /after/);
  });

  it("removes event-handler attributes and keeps the elements that carried them", () => {
    const output = render(
      'An image <img src="https://example.com/a.png" onerror="alert(1)"> and a ' +
        '<a href="https://example.com" onclick="alert(1)">link</a>',
    );

    const handlers = Array.from(output.querySelectorAll("*")).flatMap((element) =>
      element.getAttributeNames().filter((name) => name.startsWith("on")),
    );

    assert.deepEqual(handlers, []);
    assert.equal(output.querySelectorAll("img").length, 1);
    assert.equal(output.querySelector("a")?.getAttribute("href"), "https://example.com");
  });

  it("neutralises javascript: links and image sources written in plain markdown", () => {
    const output = render("[click](javascript:alert(1)) and ![picture](javascript:alert(2))");

    const urls = Array.from(output.querySelectorAll("[href], [src]")).map(
      (element) => element.getAttribute("href") ?? element.getAttribute("src") ?? "",
    );

    assert.deepEqual(
      urls.filter((url) => url.trim().toLowerCase().startsWith("javascript:")),
      [],
    );

    assert.match(output.textContent ?? "", /click/);
  });

  it("still renders ordinary markdown: bold, inline code, tables and https links", () => {
    const output = render(
      [
        "Some **bold** text and `inline code`, and [a site](https://example.com).",
        "",
        "| Name | Value |",
        "| ---- | ----- |",
        "| a    | 1     |",
      ].join("\n"),
    );

    assert.equal(output.querySelector("strong")?.textContent, "bold");
    assert.equal(output.querySelector("code")?.textContent, "inline code");
    assert.equal(output.querySelector("a")?.getAttribute("href"), "https://example.com");

    assert.deepEqual(
      Array.from(output.querySelectorAll("th")).map((cell) => cell.textContent),
      ["Name", "Value"],
    );

    assert.deepEqual(
      Array.from(output.querySelectorAll("td")).map((cell) => cell.textContent),
      ["a", "1"],
    );
  });

  it("shows HTML inside a code block as text", () => {
    const output = render("```html\n<script>alert(1)</script>\n<b>not bold</b>\n```");

    assert.equal(output.querySelectorAll("script").length, 0);
    assert.equal(output.querySelectorAll("b").length, 0);
    assert.equal(output.querySelector("pre code")?.textContent, "<script>alert(1)</script>\n<b>not bold</b>\n");
  });
});

/**
 * Turns an assistant reply's markdown into HTML that is safe to put in the
 * page.
 *
 * Replies carry whatever the agent read, including web pages fetched through
 * passthrough. marked passes raw HTML through untouched, and turns plain
 * markdown like [x](javascript:...) into a live javascript: link, so its
 * output alone would let a reply run script in the PWA, which can call the
 * API that runs prompts with bypassPermissions. DOMPurify removes scripts,
 * event-handler attributes and dangerous URLs, and keeps ordinary formatting.
 *
 * Its own file, loaded before app.js, so tests/markdown.test.ts can run it
 * with the same marked and DOMPurify the server sends the phone.
 */

/* exported renderMarkdown */
function renderMarkdown(text) {
  return DOMPurify.sanitize(marked.parse(text || ""));
}

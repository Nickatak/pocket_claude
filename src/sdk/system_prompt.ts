/**
 * The phone system prompt: config/CLAUDE.md, built by `make sync-claude`
 * from the desktop output style with config/phone-additions.md appended,
 * and sent with every SDK call as systemPrompt.append.
 *
 * Read once by server startup and handed to the process manager, rather
 * than read when a module is imported, so that importing the server's
 * modules (as the tests do) never touches the filesystem. The server still
 * refuses to start without it: startup reads it first.
 */

import fs from "fs";
import path from "path";

export const PHONE_SYSTEM_PROMPT_PATH = path.join(__dirname, "..", "..", "config", "CLAUDE.md");

export function loadPhoneSystemPrompt(file: string = PHONE_SYSTEM_PROMPT_PATH): string {
  return fs.readFileSync(file, "utf-8");
}

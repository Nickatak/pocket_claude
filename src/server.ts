/**
 * Entry point. Wires the real dependencies (the SDK's query, the phone
 * system prompt, the database, the token-expiry date) into the app
 * (src/app.ts) and the shutdown handler (src/shutdown.ts), then starts
 * listening.
 *
 * Importing this module starts the server, so nothing imports it. Tests
 * build the app through src/app.ts instead.
 */

import type { Server } from "http";
import { getSessionInfo, query } from "@anthropic-ai/claude-agent-sdk";
import { buildApp } from "./app";
import { closeDb, runMigrations } from "./db/index";
import { stopOrphanedRuns } from "./db/repository";
import { PROMPT_TIMEOUT_MS } from "./sdk/managed_query";
import { createProcessManager, resolveCwd } from "./sdk/process-manager";
import { loadPhoneSystemPrompt } from "./sdk/system_prompt";
import { readTokenExpiryConfig } from "./sdk/token_expiry";
import { createShutdown } from "./shutdown";

const PORT = parseInt(process.env.PORT || "9800", 10);

let server: Server | null = null;

async function main(): Promise<void> {
  // First, so a missing config/CLAUDE.md stops startup before anything else.
  const systemPrompt = loadPhoneSystemPrompt();

  const tokenExpiresAt = readTokenExpiryConfig(process.env);

  console.log(
    `Claude token expiry: ${tokenExpiresAt ? tokenExpiresAt.toISOString() : "not configured"}`,
  );

  await runMigrations();

  // Before listening, so no request sees a prompt the last process lost.
  const orphaned = await stopOrphanedRuns();

  console.log(
    `Startup recovery: marked ${orphaned.messages} message(s) and ${orphaned.conversations} conversation(s) stopped`,
  );

  const processManager = createProcessManager({
    runQuery: query,
    sessionExists: async (sessionId, cwd) => (await getSessionInfo(sessionId, { dir: cwd })) !== undefined,
    systemPrompt,
    timeoutMs: PROMPT_TIMEOUT_MS,
    cwd: resolveCwd(process.env),
  });

  const app = buildApp({ processManager, tokenExpiresAt });

  server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Pocket Claude listening on 0.0.0.0:${PORT}`);
  });

  const shutdown = createShutdown({
    getServer: () => server,
    abortAllAndWait: processManager.abortAllAndWait,
    closeDb,
    exit: (code) => process.exit(code),
  });

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("Startup failed:", err);
  process.exit(1);
});

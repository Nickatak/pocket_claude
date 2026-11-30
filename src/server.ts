/**
 * Pocket Claude v2 - Express server entry point.
 *
 * Single server that serves the mobile PWA frontend, provides REST
 * endpoints for conversation management, and pushes each assistant
 * message's terminal state via SSE. No relay, no separate worker - the
 * SDK runs as a child process directly from this server.
 */

import express, { type Express } from "express";
import path from "path";
import type { Server } from "http";
import { closeDb, runMigrations } from "./db/index";
import { stopOrphanedRuns } from "./db/repository";
import { abortAllAndWait } from "./sdk/process-manager";
import { readTokenExpiryConfig } from "./sdk/token_expiry";
import { conversationRouter } from "./routes/conversations";
import { tokenExpiryRouter } from "./routes/token_expiry";

const PORT = parseInt(process.env.PORT || "9800", 10);

/**
 * The browser builds of the two libraries the page renders replies with,
 * served from node_modules so the phone gets the lockfile's versions and
 * the tests run the same files. Listed one by one rather than exposing
 * node_modules.
 */
const NODE_MODULES = path.join(__dirname, "..", "node_modules");

const VENDOR_FILES: Record<string, string> = {
  "marked.min.js": path.join(NODE_MODULES, "marked", "marked.min.js"),
  "purify.min.js": path.join(NODE_MODULES, "dompurify", "dist", "purify.min.js"),
};

/**
 * Built after startup config is read, because the token-expiry route
 * needs the date and has to be mounted before the SPA fallback below,
 * which would otherwise answer it with index.html.
 */
function buildApp(tokenExpiresAt: Date | null): Express {
  const app = express();

  app.use(express.json());

  // Static frontend (PWA)
  app.use(express.static(path.join(__dirname, "..", "public")));

  for (const [name, file] of Object.entries(VENDOR_FILES)) {
    app.get(`/vendor/${name}`, (_req, res) => {
      res.sendFile(file);
    });
  }

  // API routes
  app.use("/api/conversations", conversationRouter);
  app.use("/api/token-expiry", tokenExpiryRouter(tokenExpiresAt));

  // SPA fallback - serve index.html for any unmatched route
  // Express 5 requires named wildcard params instead of bare *
  app.get("/{*path}", (_req, res) => {
    res.sendFile(path.join(__dirname, "..", "public", "index.html"));
  });

  return app;
}

let server: Server | null = null;
let shuttingDown = false;

/**
 * Graceful shutdown: stop taking new HTTP, abort active SDK runs and
 * wait for their terminal writes, drain the DB pool, exit. Docker
 * gives ~10s after SIGTERM before SIGKILL - the bounded path here
 * lands well inside that window.
 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;

  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully`);

  if (server) {
    server.close();
  }

  try {
    await abortAllAndWait();
  } catch (err) {
    console.error("Error aborting SDK processes:", err);
  }

  try {
    await closeDb();
  } catch (err) {
    console.error("Error closing DB pool:", err);
  }

  console.log("Shutdown complete");
  process.exit(0);
}

async function main(): Promise<void> {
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

  const app = buildApp(tokenExpiresAt);

  server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Pocket Claude listening on 0.0.0.0:${PORT}`);
  });

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("Startup failed:", err);
  process.exit(1);
});

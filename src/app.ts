/**
 * The Express app: the PWA's static files, the two vendored libraries, the
 * API routes and the SPA fallback.
 *
 * Its own module, with no side effects on import, so tests can build the
 * same app around a process manager that runs a fake SDK. server.ts builds
 * the real one.
 */

import express, { type Express } from "express";
import path from "path";
import type { ProcessManager } from "./sdk/process-manager";
import { conversationRouter } from "./routes/conversations";
import { tokenExpiryRouter } from "./routes/token_expiry";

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

export interface AppDependencies {
  processManager: ProcessManager;
  tokenExpiresAt: Date | null;
}

/**
 * Built after startup config is read, because the token-expiry route
 * needs the date and has to be mounted before the SPA fallback below,
 * which would otherwise answer it with index.html.
 */
export function buildApp({ processManager, tokenExpiresAt }: AppDependencies): Express {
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
  app.use("/api/conversations", conversationRouter(processManager));
  app.use("/api/token-expiry", tokenExpiryRouter(tokenExpiresAt));

  // SPA fallback - serve index.html for any unmatched route
  // Express 5 requires named wildcard params instead of bare *
  app.get("/{*path}", (_req, res) => {
    res.sendFile(path.join(__dirname, "..", "public", "index.html"));
  });

  return app;
}

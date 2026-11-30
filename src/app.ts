/**
 * The app factory. server.ts calls buildApp() with the real process manager;
 * tests can call it with one that runs a fake SDK. Importing this module has
 * no side effects.
 *
 * What the app serves, in the order it is mounted:
 *
 *   /                    static files from public/ (index.html, app.js,
 *                        markdown.js, style.css, manifest, icons)
 *   /vendor/*.min.js     marked and DOMPurify, sent from node_modules
 *   /api/conversations   routes/conversations.ts
 *   /api/token-expiry    routes/token_expiry.ts
 *   anything else        index.html (the SPA fallback)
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
 * Mount order matters: the SPA fallback answers every path not matched
 * before it, so all routes go above it.
 */
export function buildApp({ processManager, tokenExpiresAt }: AppDependencies): Express {
  const app = express();

  app.use(express.json());

  app.use(express.static(path.join(__dirname, "..", "public")));

  for (const [name, file] of Object.entries(VENDOR_FILES)) {
    app.get(`/vendor/${name}`, (_req, res) => {
      res.sendFile(file);
    });
  }

  app.use("/api/conversations", conversationRouter(processManager));
  app.use("/api/token-expiry", tokenExpiryRouter(tokenExpiresAt));

  // The SPA fallback. Express 5 needs a named wildcard ({*path}), not a bare *.
  app.get("/{*path}", (_req, res) => {
    res.sendFile(path.join(__dirname, "..", "public", "index.html"));
  });

  return app;
}

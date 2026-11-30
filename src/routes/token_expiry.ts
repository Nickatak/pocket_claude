/**
 * The route the phone polls to decide whether to show the token-expiry
 * banner. The date is read once at startup and handed in, so the route
 * only does the arithmetic against the current time.
 */

import { Router } from "express";
import { tokenExpiry } from "../sdk/token_expiry";

export function tokenExpiryRouter(expiresAt: Date | null): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tokenExpiry(expiresAt, new Date()));
  });

  return router;
}

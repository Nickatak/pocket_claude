/**
 * Tests for closeDb() in src/db/index.ts when no query has run.
 *
 * Shutdown always calls closeDb(), including when the server is stopped
 * before anything touched the database (a signal during startup). The pool
 * is only built on first use, so closing must cope with there being none.
 * No database is needed: that is the point.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { closeDb } from "../src/db/index";

describe("closeDb", () => {
  it("does nothing, and does not throw, when no query ever ran", async () => {
    await assert.doesNotReject(closeDb());
  });
});

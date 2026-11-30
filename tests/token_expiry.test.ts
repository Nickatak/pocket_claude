/**
 * Tests for the token-expiry check in src/sdk/token_expiry.ts.
 *
 * The CLI's token is opaque, so this date is the only advance notice the
 * phone gets that prompts are about to start failing. These tests pin
 * the startup rules for the date and when the warning turns on.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WARNING_WINDOW_DAYS, readTokenExpiryConfig, tokenExpiry } from "../src/sdk/token_expiry";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date("2026-11-29T12:00:00.000Z");

function daysFromNow(days: number): Date {
  return new Date(NOW.getTime() + days * DAY_MS);
}

describe("readTokenExpiryConfig", () => {
  it("refuses a token that comes without an expiry date", () => {
    assert.throws(
      () => readTokenExpiryConfig({ CLAUDE_CODE_OAUTH_TOKEN: "a-token" }),
      /CLAUDE_TOKEN_EXPIRES_AT/,
    );
  });

  it("refuses an expiry date it cannot read, naming the value", () => {
    assert.throws(
      () => readTokenExpiryConfig({ CLAUDE_CODE_OAUTH_TOKEN: "a-token", CLAUDE_TOKEN_EXPIRES_AT: "next june" }),
      /next june/,
    );
  });

  it("returns no date when neither is set, as in local development", () => {
    assert.equal(readTokenExpiryConfig({}), null);
  });

  it("returns the configured date", () => {
    const expiresAt = readTokenExpiryConfig({
      CLAUDE_CODE_OAUTH_TOKEN: "a-token",
      CLAUDE_TOKEN_EXPIRES_AT: "2027-06-24",
    });

    assert.equal(expiresAt?.toISOString(), "2027-06-24T00:00:00.000Z");
  });
});

describe("tokenExpiry", () => {
  it("reports unknown, with no date or day count, when no date is configured", () => {
    assert.deepEqual(tokenExpiry(null, NOW), { state: "unknown", expiresAt: null, daysLeft: null });
  });

  it("does not warn while the expiry is more than the warning window away", () => {
    const expiry = tokenExpiry(daysFromNow(WARNING_WINDOW_DAYS + 1), NOW);

    assert.equal(expiry.state, "ok");
    assert.equal(expiry.daysLeft, WARNING_WINDOW_DAYS + 1);
  });

  it("warns once the expiry is within the warning window", () => {
    const expiry = tokenExpiry(daysFromNow(WARNING_WINDOW_DAYS), NOW);

    assert.equal(expiry.state, "expiring");
    assert.equal(expiry.daysLeft, WARNING_WINDOW_DAYS);
  });

  it("still counts 1 day left when the token ends later today", () => {
    const expiry = tokenExpiry(new Date(NOW.getTime() + 3 * HOUR_MS), NOW);

    assert.equal(expiry.state, "expiring");
    assert.equal(expiry.daysLeft, 1);
  });

  it("reports expired from the expiry instant onward", () => {
    assert.equal(tokenExpiry(NOW, NOW).state, "expired");
    assert.equal(tokenExpiry(daysFromNow(-3), NOW).state, "expired");
  });

  it("gives the expiry date back as an ISO 8601 string", () => {
    assert.equal(tokenExpiry(daysFromNow(90), NOW).expiresAt, "2027-02-27T12:00:00.000Z");
  });
});

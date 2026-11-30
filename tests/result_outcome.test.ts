/**
 * Tests for resultOutcome() in src/sdk/result_outcome.ts, which decides
 * whether the SDK's result event becomes a reply or an error.
 *
 * A wrong call either hides a failure as an ordinary reply (the phone shows
 * it in a normal bubble and the database says the prompt succeeded) or turns
 * a real reply into an error. The API-error case below uses the fields SDK
 * 0.3.332 sent for a request naming a model that does not exist.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resultOutcome } from "../src/sdk/result_outcome";

describe("resultOutcome", () => {
  it("treats a success that is not flagged as an error as the reply, text unchanged", () => {
    const outcome = resultOutcome({ subtype: "success", is_error: false, result: "Here is **the answer**." });

    assert.deepEqual(outcome, { status: "success", text: "Here is **the answer**." });
  });

  it("treats a success flagged is_error as an error, keeping the text and adding the status and reason", () => {
    const outcome = resultOutcome({
      subtype: "success",
      is_error: true,
      api_error_status: 404,
      terminal_reason: "api_error",
      result: "There's an issue with the selected model (claude-does-not-exist-1). It may not exist or you may not have access to it.",
    });

    assert.deepEqual(outcome, {
      status: "error",
      error:
        "There's an issue with the selected model (claude-does-not-exist-1). It may not exist or you may not have access to it. " +
        "[subtype=success, api_error_status=404, terminal_reason=api_error]",
    });
  });

  it("treats a non-success subtype as an error, joining the SDK's error list", () => {
    const outcome = resultOutcome({
      subtype: "error_max_turns",
      is_error: true,
      errors: ["Reached maximum number of turns (5)", "Last tool call did not finish"],
    });

    assert.deepEqual(outcome, {
      status: "error",
      error: "Reached maximum number of turns (5); Last tool call did not finish [subtype=error_max_turns]",
    });
  });

  it("still says what happened, naming the subtype, when an error carries no text or diagnostics", () => {
    const outcome = resultOutcome({ subtype: "error_during_execution" });

    assert.equal(outcome.status, "error");

    if (outcome.status === "error") {
      assert.match(outcome.error, /error_during_execution/);
      assert.notEqual(outcome.error.trim(), "");
    }
  });
});

/**
 * Tests for promptHttpError() in src/routes/http_errors.ts, which picks the
 * status code a failed POST /:id/messages answers with.
 *
 * The client tells "wait for the running prompt" from "no such
 * conversation" from "the server is broken" by this code alone; before it,
 * every failure was a 409.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { promptHttpError } from "../src/routes/http_errors";
import { ConversationBusyError, ConversationNotFoundError } from "../src/sdk/prompt_errors";

describe("promptHttpError", () => {
  it("answers a conversation that already has a running prompt with 409", () => {
    assert.deepEqual(promptHttpError(new ConversationBusyError()), {
      status: 409,
      body: { error: "Conversation already has an active prompt" },
    });
  });

  it("answers a conversation that does not exist with 404, naming it", () => {
    const id = "00000000-0000-4000-8000-0000000000ff";

    assert.deepEqual(promptHttpError(new ConversationNotFoundError(id)), {
      status: 404,
      body: { error: `Conversation not found: ${id}` },
    });
  });

  it("answers any other failure with 500, keeping its own message", () => {
    assert.deepEqual(promptHttpError(new Error("connect ECONNREFUSED 10.20.0.120:5432")), {
      status: 500,
      body: { error: "Failed to run prompt: connect ECONNREFUSED 10.20.0.120:5432" },
    });
  });
});

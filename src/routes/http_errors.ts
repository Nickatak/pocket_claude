/**
 * Which HTTP status a failure gets, so the client can tell "a prompt is
 * already running" from "no such conversation" from "the server broke".
 *
 * Kept apart from the router, which imports the process manager and with
 * it the SDK, so the mapping can be tested on its own.
 */

import { ConversationBusyError, ConversationNotFoundError } from "../sdk/prompt_errors";

export interface HttpError {
  status: number;
  body: { error: string };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Conversation IDs are UUIDs. Anything else cannot name a conversation, and
 * handed to Postgres it fails as a server error rather than a missing one.
 */
export function isConversationId(value: string): boolean {
  return UUID.test(value);
}

/**
 * The answer to a failed POST /:id/messages. Unexpected failures keep their
 * own message, so the phone shows the real reason rather than a generic one.
 */
export function promptHttpError(error: unknown): HttpError {
  if (error instanceof ConversationBusyError) {
    return { status: 409, body: { error: error.message } };
  }

  if (error instanceof ConversationNotFoundError) {
    return { status: 404, body: { error: error.message } };
  }

  const message = error instanceof Error ? error.message : String(error);

  return { status: 500, body: { error: `Failed to run prompt: ${message}` } };
}

/**
 * The reasons runPrompt refuses to start a prompt, as their own types so
 * the HTTP layer can answer each with its own status code instead of
 * treating every failure alike.
 *
 * No imports, so the route's error mapping can be tested without loading
 * the SDK or the database.
 */

export class ConversationBusyError extends Error {
  constructor() {
    super("Conversation already has an active prompt");
    this.name = "ConversationBusyError";
  }
}

export class ConversationNotFoundError extends Error {
  constructor(conversationId: string) {
    super(`Conversation not found: ${conversationId}`);
    this.name = "ConversationNotFoundError";
  }
}

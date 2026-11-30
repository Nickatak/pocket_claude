/**
 * The events the server pushes to the phone over SSE. There is one per
 * assistant message, sent when the message reaches a terminal status; the
 * phone shows "Thinking..." until it arrives. The `connected` frame the
 * events route writes when a stream opens is not one of these types.
 */

export interface MessageTransitionEvent {
  type: "message_transition";
  messageId: string;
  status: "complete" | "stopped" | "error";
  content: string;
}

export type SSEEvent = MessageTransitionEvent;

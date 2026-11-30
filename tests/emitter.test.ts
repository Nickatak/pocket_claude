/**
 * Tests for the SSE emitter.
 *
 * The emitter is the only path by which a finished assistant message
 * reaches a phone that is watching live. These tests pin who receives
 * an event and who does not: a delivery to the wrong conversation would
 * put one chat's answer into another.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { emit, subscribe } from "../src/sse/emitter";
import type { SSEEvent } from "../src/sse/types";

/**
 * The emitter keeps its listeners in module state, so every test uses
 * conversation IDs no other test has seen.
 */
function newConversationId(): string {
  return randomUUID();
}

function transitionEvent(content: string): SSEEvent {
  return {
    type: "message_transition",
    messageId: randomUUID(),
    status: "complete",
    content,
  };
}

/**
 * A listener that keeps what it was given, so a test can assert on
 * exactly which events arrived.
 */
function recordingListener(): {
  received: SSEEvent[];
  listener: (event: SSEEvent) => void;
} {
  const received: SSEEvent[] = [];

  return { received, listener: (event) => received.push(event) };
}

describe("SSE emitter", () => {
  it("delivers an event to every subscriber of its conversation and to no subscriber of another", () => {
    const watchedConversation = newConversationId();
    const otherConversation = newConversationId();
    const firstWatcher = recordingListener();
    const secondWatcher = recordingListener();
    const otherWatcher = recordingListener();

    subscribe(watchedConversation, firstWatcher.listener);
    subscribe(watchedConversation, secondWatcher.listener);
    subscribe(otherConversation, otherWatcher.listener);

    const event = transitionEvent("the answer");

    emit(watchedConversation, event);

    assert.deepEqual(firstWatcher.received, [event]);
    assert.deepEqual(secondWatcher.received, [event]);
    assert.deepEqual(otherWatcher.received, []);
  });

  it("stops delivering to a listener once it has unsubscribed", () => {
    const conversation = newConversationId();
    const leaver = recordingListener();
    const stayer = recordingListener();

    const unsubscribeLeaver = subscribe(conversation, leaver.listener);

    subscribe(conversation, stayer.listener);

    const beforeLeaving = transitionEvent("first");

    emit(conversation, beforeLeaving);
    unsubscribeLeaver();

    const afterLeaving = transitionEvent("second");

    emit(conversation, afterLeaving);

    assert.deepEqual(leaver.received, [beforeLeaving]);
    assert.deepEqual(stayer.received, [beforeLeaving, afterLeaving]);
  });

  it("does nothing, and does not throw, when a conversation has no subscribers", () => {
    const neverWatched = newConversationId();

    assert.doesNotThrow(() => emit(neverWatched, transitionEvent("unseen")));

    const noLongerWatched = newConversationId();
    const leaver = recordingListener();
    const unsubscribe = subscribe(noLongerWatched, leaver.listener);

    unsubscribe();

    assert.doesNotThrow(() => emit(noLongerWatched, transitionEvent("unseen")));
    assert.deepEqual(leaver.received, []);
  });
});

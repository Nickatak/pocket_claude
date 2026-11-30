/**
 * Tests for ManagedQuery in src/sdk/managed_query.ts: one prompt, from the
 * assistant row it inserts to the single terminal write and SSE event.
 *
 * This is the path every prompt takes. If it records the wrong status, the
 * phone shows an error as an answer or an answer as an error; if it never
 * writes, the conversation stays "Thinking..." until a restart; if it loses
 * the session ID, the next prompt forgets the conversation.
 *
 * The SDK is a hand-written fake (the RunQuery the class is given), the
 * database is a real Postgres from tests/db/test_database.ts.
 */

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { sql } from "drizzle-orm";
import { closeDb, getDb, runMigrations } from "../../src/db/index";
import * as repository from "../../src/db/repository";
import { ManagedQuery, type ManagedQueryConfig, type RunQuery } from "../../src/sdk/managed_query";
import { subscribe } from "../../src/sse/emitter";
import type { SSEEvent } from "../../src/sse/types";
import { createTestDatabase, type TestDatabase } from "./test_database";

let database: TestDatabase;

before(async () => {
  database = await createTestDatabase();
  await runMigrations();
});

after(async () => {
  await closeDb();
  await database.drop();
});

beforeEach(async () => {
  await getDb().execute(sql`TRUNCATE messages, conversations`);
});

const SYSTEM_PROMPT = "phone system prompt for tests";
const CWD = "/work/dir";

/**
 * A limit for tests that wait on an abort. The prompt timeout in config()
 * is 60 seconds, far past this, so a test that passes inside the limit was
 * ended by what it meant to test (stop(), or a short timeout) and not by
 * the prompt timeout; and a broken abort fails the test instead of hanging
 * the run.
 */
const ABORT_TEST_LIMIT = { timeout: 5_000 };

type SdkEvent = { type: string } & Record<string, unknown>;

interface RecordedCall {
  prompt: string;
  options: Record<string, unknown>;
}

/**
 * Stands in for the SDK's query(). Records each call, and plays whatever
 * script the test gives it: a list of events, a throw, a wait for the
 * abort signal, or a custom generator.
 */
class FakeSdk {
  readonly calls: RecordedCall[] = [];

  constructor(private readonly script: (call: RecordedCall) => AsyncIterable<SdkEvent>) {}

  readonly runQuery: RunQuery = (params) => {
    const call = { prompt: params.prompt, options: params.options };

    this.calls.push(call);

    return this.script(call);
  };
}

/** An SDK that yields these events, in order. */
function yielding(...events: SdkEvent[]): FakeSdk {
  return new FakeSdk(async function* () {
    for (const event of events) {
      yield event;
    }
  });
}

/** An SDK whose first read fails, as when its process cannot start. */
function throwing(message: string): FakeSdk {
  return new FakeSdk(() => ({
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(new Error(message)),
    }),
  }));
}

/**
 * An SDK that runs until its abort signal fires, then throws the way the
 * real one does on abort.
 */
function waitingForAbort(): FakeSdk {
  return new FakeSdk(async function* (call) {
    const controller = call.options.abortController as AbortController;

    await new Promise((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("Operation aborted")));
    });

    yield { type: "never" };
  });
}

function success(text: string, sessionId?: string): SdkEvent {
  return { type: "result", subtype: "success", is_error: false, result: text, ...(sessionId ? { session_id: sessionId } : {}) };
}

function config(sdk: FakeSdk, overrides: Partial<ManagedQueryConfig> = {}): ManagedQueryConfig {
  return { runQuery: sdk.runQuery, systemPrompt: SYSTEM_PROMPT, timeoutMs: 60_000, ...overrides };
}

/** A conversation in the state runPrompt leaves it in before ManagedQuery starts. */
async function runningConversation(sessionId?: string): Promise<string> {
  const id = randomUUID();

  await repository.createConversation(id, CWD, "a conversation");

  if (sessionId) {
    await repository.updateConversationStatus(id, "running", sessionId);
  }

  return id;
}

async function assistantMessage(conversationId: string, messageId: string) {
  const messages = await repository.getMessages(conversationId);

  return messages.find((message) => message.id === messageId);
}

/** Collects every SSE event for a conversation. */
function recordEvents(conversationId: string): SSEEvent[] {
  const events: SSEEvent[] = [];

  subscribe(conversationId, (event) => events.push(event));

  return events;
}

describe("ManagedQuery", () => {
  it("has the assistant row in the database as running before the SDK is read", async () => {
    const conversationId = await runningConversation();
    let statusWhenSdkWasRead: string | undefined;

    const sdk = new FakeSdk(async function* () {
      const rows = await getDb().execute(sql`SELECT status FROM messages WHERE role = 'assistant'`);

      statusWhenSdkWasRead = rows.rows[0]?.status as string | undefined;

      yield success("done");
    });

    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, undefined, "hi");

    await query.done;

    assert.equal(statusWhenSdkWasRead, "running");
  });

  it("stores a successful reply as complete, sets the conversation idle and saves the session ID", async () => {
    const conversationId = await runningConversation();
    const sdk = yielding(success("Here is **the answer**.", "session-1"));
    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, undefined, "hi");

    await query.done;

    const message = await assistantMessage(conversationId, query.id);
    const conversation = await repository.getConversation(conversationId);

    assert.equal(message?.status, "complete");
    assert.equal(message?.content, "Here is **the answer**.");
    assert.equal(conversation?.status, "idle");
    assert.equal(conversation?.sessionId, "session-1");
  });

  it("stores a result flagged is_error as an error with the SDK's message and diagnostics", async () => {
    const conversationId = await runningConversation();

    const sdk = yielding({
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 404,
      terminal_reason: "api_error",
      result: "There's an issue with the selected model.",
    });

    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, undefined, "hi");

    await query.done;

    const message = await assistantMessage(conversationId, query.id);

    assert.equal(message?.status, "error");
    assert.equal(message?.content, "Error: There's an issue with the selected model. [subtype=success, api_error_status=404, terminal_reason=api_error]");
    assert.equal((await repository.getConversation(conversationId))?.status, "error");
  });

  it("stores a non-success result as an error", async () => {
    const conversationId = await runningConversation();

    const sdk = yielding({ type: "result", subtype: "error_max_turns", is_error: true, errors: ["Reached maximum number of turns"] });
    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, undefined, "hi");

    await query.done;

    const message = await assistantMessage(conversationId, query.id);

    assert.equal(message?.status, "error");
    assert.equal(message?.content, "Error: Reached maximum number of turns [subtype=error_max_turns]");
  });

  it("stores an SDK that throws as an error carrying the thrown message", async () => {
    const conversationId = await runningConversation();
    const query = await ManagedQuery.create(config(throwing("spawn claude ENOENT")), conversationId, CWD, undefined, "hi");

    await query.done;

    const message = await assistantMessage(conversationId, query.id);

    assert.equal(message?.status, "error");
    assert.equal(message?.content, "Error: spawn claude ENOENT");
    assert.equal((await repository.getConversation(conversationId))?.status, "error");
  });

  it("stores a prompt stopped mid-run as stopped, with the conversation stopped", ABORT_TEST_LIMIT, async () => {
    const conversationId = await runningConversation();
    const query = await ManagedQuery.create(config(waitingForAbort()), conversationId, CWD, undefined, "hi");

    query.stop();
    await query.done;

    const message = await assistantMessage(conversationId, query.id);

    assert.equal(message?.status, "stopped");
    assert.equal(message?.content, "(stopped)");
    assert.equal((await repository.getConversation(conversationId))?.status, "stopped");
  });

  it("stops a prompt that runs past the timeout, recording it as stopped", ABORT_TEST_LIMIT, async () => {
    const conversationId = await runningConversation();
    const query = await ManagedQuery.create(config(waitingForAbort(), { timeoutMs: 50 }), conversationId, CWD, undefined, "hi");

    await query.done;

    const message = await assistantMessage(conversationId, query.id);

    assert.equal(message?.status, "stopped");
    assert.equal(message?.content, "(stopped)");
  });

  it("stores an error when the SDK's events end without a result", async () => {
    const conversationId = await runningConversation();
    const sdk = yielding({ type: "system", subtype: "init" }, { type: "assistant" });
    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, undefined, "hi");

    await query.done;

    const message = await assistantMessage(conversationId, query.id);

    assert.equal(message?.status, "error");
    assert.equal(message?.content, "Error: Query ended without a terminal result event");
  });

  it("ignores events before the result, and reads nothing after the first result", async () => {
    const conversationId = await runningConversation();
    let readPastFirstResult = false;

    const sdk = new FakeSdk(async function* () {
      yield { type: "system", subtype: "init" };
      yield { type: "assistant", message: { content: [{ type: "text", text: "partial text" }] } };
      yield success("the first result");
      readPastFirstResult = true;
      yield success("a second result");
    });

    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, undefined, "hi");

    await query.done;

    assert.equal((await assistantMessage(conversationId, query.id))?.content, "the first result");
    assert.equal(readPastFirstResult, false);
  });

  it("sends exactly one SSE event, after the database already holds the final state", async () => {
    const conversationId = await runningConversation();
    const events = recordEvents(conversationId);
    const statusesSeenByListener: Promise<string | undefined>[] = [];

    subscribe(conversationId, (event) => {
      if (event.type === "message_transition") {
        statusesSeenByListener.push(assistantMessage(conversationId, event.messageId).then((message) => message?.status));
      }
    });

    const query = await ManagedQuery.create(config(yielding(success("the answer"))), conversationId, CWD, undefined, "hi");

    await query.done;

    assert.deepEqual(events, [
      { type: "message_transition", messageId: query.id, status: "complete", content: "the answer" },
    ]);

    assert.deepEqual(await Promise.all(statusesSeenByListener), ["complete"]);
  });

  it("keeps the previous session ID when the result carries none, including on error", async () => {
    const answeredWithoutSession = await runningConversation("session-before");
    const answered = await ManagedQuery.create(config(yielding(success("ok"))), answeredWithoutSession, CWD, "session-before", "hi");

    await answered.done;

    assert.equal((await repository.getConversation(answeredWithoutSession))?.sessionId, "session-before");

    const failedWithoutSession = await runningConversation("session-before");
    const failed = await ManagedQuery.create(config(throwing("boom")), failedWithoutSession, CWD, "session-before", "hi");

    await failed.done;

    assert.equal((await repository.getConversation(failedWithoutSession))?.sessionId, "session-before");
  });

  it("stores a new session ID from the result in place of the previous one", async () => {
    const conversationId = await runningConversation("session-before");
    const query = await ManagedQuery.create(config(yielding(success("ok", "session-after"))), conversationId, CWD, "session-before", "hi");

    await query.done;

    assert.equal((await repository.getConversation(conversationId))?.sessionId, "session-after");
  });

  it("asks the SDK for the pinned model, the cwd, bypassPermissions, the phone prompt and project settings only", async () => {
    const conversationId = await runningConversation();
    const sdk = yielding(success("ok"));
    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, undefined, "the prompt text");

    await query.done;

    assert.equal(sdk.calls.length, 1);

    const [{ prompt, options }] = sdk.calls;

    assert.equal(prompt, "the prompt text");
    assert.equal(options.model, "claude-opus-5-5");
    assert.equal(options.cwd, CWD);
    assert.equal(options.permissionMode, "bypassPermissions");
    assert.deepEqual(options.systemPrompt, { type: "preset", preset: "claude_code", append: SYSTEM_PROMPT });
    assert.deepEqual(options.settingSources, ["project"]);
    assert.ok(options.abortController instanceof AbortController);
    assert.equal("resume" in options, false);
  });

  it("asks the SDK to resume the conversation's session when it has one", async () => {
    const conversationId = await runningConversation("session-before");
    const sdk = yielding(success("ok"));
    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, "session-before", "hi");

    await query.done;

    assert.equal(sdk.calls[0].options.resume, "session-before");
  });

  it("resolves done only once the terminal write has landed", ABORT_TEST_LIMIT, async () => {
    const conversationId = await runningConversation();

    let releaseResult: () => void = () => {};

    const resultReleased = new Promise<void>((resolve) => (releaseResult = resolve));

    const sdk = new FakeSdk(async function* () {
      await resultReleased;
      yield success("late answer");
    });

    const query = await ManagedQuery.create(config(sdk), conversationId, CWD, undefined, "hi");
    let doneResolved = false;

    void query.done.then(() => (doneResolved = true));

    // Give the run every chance to finish early: it must not.
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(doneResolved, false);
    assert.equal((await assistantMessage(conversationId, query.id))?.status, "running");

    releaseResult();
    await query.done;

    assert.equal((await assistantMessage(conversationId, query.id))?.status, "complete");
  });
});

/**
 * Tests for src/db/repository.ts against a real Postgres.
 *
 * These functions are every read and write the routes and the process
 * manager make outside ManagedQuery: the sidebar's list and order, the
 * messages a phone catches up from, the status a prompt starts with, and
 * the startup sweep that frees conversations a crash left running.
 */

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { sql } from "drizzle-orm";
import { closeDb, getDb, runMigrations } from "../../src/db/index";
import * as repository from "../../src/db/repository";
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

// Every test starts from empty tables.
beforeEach(async () => {
  await getDb().execute(sql`TRUNCATE messages, conversations`);
});

async function setConversationUpdatedAt(id: string, iso: string): Promise<void> {
  await getDb().execute(sql`UPDATE conversations SET updated_at = ${iso} WHERE id = ${id}`);
}

async function setMessageCreatedAt(id: string, iso: string): Promise<void> {
  await getDb().execute(sql`UPDATE messages SET created_at = ${iso} WHERE id = ${id}`);
}

/** Inserts a conversation in a given state, bypassing the repository. */
async function seedConversation(status: string): Promise<string> {
  const id = randomUUID();

  await getDb().execute(sql`INSERT INTO conversations (id, title, status) VALUES (${id}, 'seeded', ${status})`);

  return id;
}

/** Inserts an assistant message in a given state, bypassing the repository. */
async function seedAssistantMessage(conversationId: string, status: string, content: string | null): Promise<string> {
  const id = randomUUID();

  await getDb().execute(sql`
    INSERT INTO messages (id, conversation_id, role, status, content)
    VALUES (${id}, ${conversationId}, 'assistant', ${status}, ${content})
  `);

  return id;
}

describe("createConversation and getConversation", () => {
  it("stores the id, title and cwd with status running, and reads it back", async () => {
    const id = randomUUID();

    await repository.createConversation(id, "/work/dir", "First prompt");

    const conversation = await repository.getConversation(id);

    assert.equal(conversation?.id, id);
    assert.equal(conversation?.title, "First prompt");
    assert.equal(conversation?.cwd, "/work/dir");
    assert.equal(conversation?.status, "running");
    assert.equal(conversation?.sessionId, null);
  });

  it("returns undefined for a conversation that does not exist", async () => {
    assert.equal(await repository.getConversation(randomUUID()), undefined);
  });
});

describe("listConversations", () => {
  it("orders by updated_at, newest first, and returns at most 50", async () => {
    const ids: string[] = [];

    // 51 conversations, the i-th updated i minutes after a fixed start.
    for (let i = 0; i < 51; i++) {
      const id = randomUUID();

      await repository.createConversation(id, "/work/dir", `conversation ${i}`);
      await setConversationUpdatedAt(id, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString());
      ids.push(id);
    }

    const listed = await repository.listConversations();
    const expected = ids.slice(1).reverse();

    assert.equal(listed.length, 50);
    assert.deepEqual(listed.map((row) => row.id), expected);
  });
});

describe("updateConversationStatus", () => {
  it("sets the status and moves updated_at forward", async () => {
    const id = randomUUID();

    await repository.createConversation(id, "/work/dir", "a");
    await setConversationUpdatedAt(id, "2026-01-01T00:00:00Z");
    await repository.updateConversationStatus(id, "idle");

    const conversation = await repository.getConversation(id);

    assert.equal(conversation?.status, "idle");
    assert.ok(conversation!.updatedAt > new Date("2026-01-01T00:00:00Z"));
  });

  it("sets session_id when one is given and leaves it alone when not", async () => {
    const id = randomUUID();

    await repository.createConversation(id, "/work/dir", "a");
    await repository.updateConversationStatus(id, "idle", "session-1");

    assert.equal((await repository.getConversation(id))?.sessionId, "session-1");

    await repository.updateConversationStatus(id, "running");

    assert.equal((await repository.getConversation(id))?.sessionId, "session-1");
  });
});

describe("insertUserMessage and getMessages", () => {
  it("stores a user message as complete with its content", async () => {
    const conversationId = randomUUID();
    const messageId = randomUUID();

    await repository.createConversation(conversationId, "/work/dir", "a");
    await repository.insertUserMessage(messageId, conversationId, "hello there");

    const [message] = await repository.getMessages(conversationId);

    assert.equal(message.id, messageId);
    assert.equal(message.role, "user");
    assert.equal(message.status, "complete");
    assert.equal(message.content, "hello there");
  });

  it("returns only that conversation's messages, oldest first", async () => {
    const conversationId = randomUUID();
    const otherConversationId = randomUUID();

    await repository.createConversation(conversationId, "/work/dir", "a");
    await repository.createConversation(otherConversationId, "/work/dir", "b");

    const later = randomUUID();
    const earlier = randomUUID();

    // Inserted in the opposite order to their timestamps.
    await repository.insertUserMessage(later, conversationId, "second");
    await repository.insertUserMessage(earlier, conversationId, "first");
    await repository.insertUserMessage(randomUUID(), otherConversationId, "elsewhere");
    await setMessageCreatedAt(later, "2026-01-01T00:02:00Z");
    await setMessageCreatedAt(earlier, "2026-01-01T00:01:00Z");

    const messages = await repository.getMessages(conversationId);

    assert.deepEqual(messages.map((message) => message.content), ["first", "second"]);
  });
});

describe("stopOrphanedRuns", () => {
  it("marks running messages and conversations stopped, touches nothing else, and returns the counts", async () => {
    const crashed = await seedConversation("running");
    const orphan = await seedAssistantMessage(crashed, "running", null);
    const answered = await seedAssistantMessage(crashed, "complete", "an answer");
    const idle = await seedConversation("idle");
    const failed = await seedConversation("error");
    const stoppedByHand = await seedAssistantMessage(idle, "stopped", "(stopped)");

    const counts = await repository.stopOrphanedRuns();

    assert.deepEqual(counts, { messages: 1, conversations: 1 });

    const crashedMessages = await repository.getMessages(crashed);
    const byId = new Map(crashedMessages.map((message) => [message.id, message]));

    assert.equal(byId.get(orphan)?.status, "stopped");

    // The literal text, not the constant: it is what the phone shows, and a
    // change to it should fail here.
    assert.equal(byId.get(orphan)?.content, "(stopped: server restarted)");
    assert.equal(byId.get(answered)?.status, "complete");
    assert.equal(byId.get(answered)?.content, "an answer");

    assert.equal((await repository.getConversation(crashed))?.status, "stopped");
    assert.equal((await repository.getConversation(idle))?.status, "idle");
    assert.equal((await repository.getConversation(failed))?.status, "error");

    const [handStopped] = await repository.getMessages(idle);

    assert.equal(handStopped.id, stoppedByHand);
    assert.equal(handStopped.content, "(stopped)");
  });

  it("returns zero counts when nothing is running", async () => {
    await seedConversation("idle");

    assert.deepEqual(await repository.stopOrphanedRuns(), { messages: 0, conversations: 0 });
  });
});

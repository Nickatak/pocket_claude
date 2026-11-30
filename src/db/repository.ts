/**
 * Every database read and write the routes and the process manager make.
 * ManagedQuery makes its own writes for the assistant message it owns, in
 * managed_query.ts.
 */

import { eq, desc, sql } from "drizzle-orm";
import { getDb } from "./index";
import { conversations, messages } from "./schema";

// -- Conversations --

/** Created `running`, because a conversation only ever starts with its first prompt. */
export async function createConversation(
  id: string,
  cwd: string,
  title: string,
): Promise<void> {
  const db = getDb();

  await db.insert(conversations).values({
    id,
    cwd,
    title,
    status: "running",
  });
}

/** Undefined when there is no such conversation. */
export async function getConversation(conversationId: string) {
  const db = getDb();
  const rows = await db
    .select()
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);

  return rows[0];
}

/** The sidebar, most recently sent-to first. */
export async function listConversations(limit = 50) {
  const db = getDb();

  return db
    .select()
    .from(conversations)
    .orderBy(desc(conversations.updatedAt))
    .limit(limit);
}

/**
 * Also sets updated_at, which orders the sidebar. Called when a prompt
 * starts; the terminal write goes through ManagedQuery instead and leaves
 * updated_at alone.
 */
export async function updateConversationStatus(
  conversationId: string,
  status: "idle" | "running" | "stopped" | "error",
  sessionId?: string,
): Promise<void> {
  const db = getDb();
  const updates: Record<string, unknown> = {
    status,
    updatedAt: sql`now()`,
  };

  if (sessionId !== undefined) {
    updates.sessionId = sessionId;
  }

  await db
    .update(conversations)
    .set(updates)
    .where(eq(conversations.id, conversationId));
}

// -- Startup recovery --

/** What a prompt the server lost track of says in place of an answer. */
export const ORPHANED_RUN_CONTENT = "(stopped: server restarted)";

/**
 * A prompt's terminal write happens in-process, so a process that dies
 * without its shutdown handler (SIGKILL, OOM, power loss) leaves the
 * message and its conversation `running` for good, and the phone will not
 * send in a conversation with a running bubble. At startup nothing is
 * running yet, so every `running` row is one of those, and gets the same
 * terminal state a manual stop would give it.
 *
 * Relies on the app running as one instance (docs/ARCHITECTURE.md,
 * Constraints): a second server on the same database would have its live
 * prompts marked stopped.
 */
export async function stopOrphanedRuns(): Promise<{ messages: number; conversations: number }> {
  const db = getDb();

  const stoppedMessages = await db
    .update(messages)
    .set({ status: "stopped", content: ORPHANED_RUN_CONTENT })
    .where(eq(messages.status, "running"))
    .returning({ id: messages.id });

  const stoppedConversations = await db
    .update(conversations)
    .set({ status: "stopped" })
    .where(eq(conversations.status, "running"))
    .returning({ id: conversations.id });

  return { messages: stoppedMessages.length, conversations: stoppedConversations.length };
}

// -- Messages --
//
// Assistant message writes happen inside ManagedQuery (full lifecycle).
// User messages are atomic (no lifecycle), so they go through here.

export async function insertUserMessage(
  id: string,
  conversationId: string,
  content: string,
): Promise<void> {
  const db = getDb();

  await db.insert(messages).values({
    id,
    conversationId,
    role: "user",
    status: "complete",
    content,
  });
}

/** Oldest first: what the phone renders a conversation from, and catches up from. */
export async function getMessages(conversationId: string) {
  const db = getDb();

  return db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(messages.createdAt);
}

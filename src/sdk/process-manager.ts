/**
 * Tracks active ManagedQueries by conversation, so the stop route and the
 * shutdown handler can find them. It starts prompts, stops them, and
 * aborts them all at shutdown. The message lifecycle, its database writes
 * and its SSE event belong to ManagedQuery.
 *
 * Only one prompt runs at a time per conversation. New prompts to a
 * conversation that already has an active ManagedQuery are rejected.
 */

import { randomUUID } from "crypto";
import * as repository from "../db/repository";
import { ManagedQuery, type ManagedQueryConfig } from "./managed_query";
import { ConversationBusyError, ConversationNotFoundError } from "./prompt_errors";

const TITLE_MAX_LEN = 40;

/** Where prompts run when DEFAULT_CWD is not set. */
const FALLBACK_CWD = "/home/nick/tools/pocket_claude_workspace";

export interface ProcessManagerConfig extends ManagedQueryConfig {
  /** The directory every prompt runs in. */
  cwd: string;
}

export interface ProcessManager {
  /**
   * Starts a prompt in a new conversation (conversationId undefined) or an
   * existing one. Resolves once the assistant message row exists; the
   * prompt keeps running after that. Throws ConversationBusyError or
   * ConversationNotFoundError for an existing conversation it can't use.
   */
  runPrompt(
    conversationId: string | undefined,
    promptText: string,
  ): Promise<{ conversationId: string; messageId: string }>;

  /** Aborts the conversation's active prompt. False if it has none. */
  stop(conversationId: string): boolean;

  /** Whether the conversation has an active prompt, by the in-memory map rather than the database. */
  isRunning(conversationId: string): boolean;

  /**
   * Aborts every active prompt and waits for each one's terminal write.
   * Shutdown calls it before draining the connection pool, so the writes
   * land first.
   */
  abortAllAndWait(): Promise<void>;
}

/** The working directory for prompts: DEFAULT_CWD, or the fallback. */
export function resolveCwd(env: NodeJS.ProcessEnv): string {
  return env.DEFAULT_CWD || FALLBACK_CWD;
}

/** The sidebar shows one line per conversation, so the title is the first prompt on one line, cut short. */
function deriveTitle(promptText: string): string {
  const flat = promptText.replace(/\s+/g, " ").trim();
  if (flat.length <= TITLE_MAX_LEN) return flat;

  return flat.slice(0, TITLE_MAX_LEN - 1).trimEnd() + "…";
}

/**
 * Creates the map of active ManagedQueries and returns the four functions
 * that close over it: runPrompt, stop, isRunning and abortAllAndWait.
 *
 * Each call gets its own empty map. Server startup makes the one real
 * process manager with the SDK and the phone system prompt; each test makes
 * its own with a fake SDK and a short timeout.
 */
export function createProcessManager(config: ProcessManagerConfig): ProcessManager {
  const activeQueries = new Map<string, ManagedQuery>();

  function isRunning(conversationId: string): boolean {
    return activeQueries.has(conversationId);
  }

  function stop(conversationId: string): boolean {
    const mq = activeQueries.get(conversationId);
    if (!mq) return false;

    mq.stop();

    return true;
  }

  async function abortAllAndWait(): Promise<void> {
    const all = Array.from(activeQueries.values());
    for (const mq of all) mq.stop();
    await Promise.all(all.map((mq) => mq.done));
  }

  async function runPrompt(
    conversationId: string | undefined,
    promptText: string,
  ): Promise<{ conversationId: string; messageId: string }> {
    let sessionId: string;

    if (!conversationId) {
      conversationId = randomUUID();
      sessionId = randomUUID();
      await repository.createConversation(conversationId, config.cwd, deriveTitle(promptText), sessionId);
    } else {
      if (activeQueries.has(conversationId)) {
        throw new ConversationBusyError();
      }

      // Checked before any write: an unknown ID would otherwise update no
      // rows and then fail the user message's foreign key.
      const conversation = await repository.getConversation(conversationId);

      if (!conversation) {
        throw new ConversationNotFoundError(conversationId);
      }

      sessionId = conversation.sessionId;
      await repository.updateConversationStatus(conversationId, "running");
    }

    const userMessageId = randomUUID();
    await repository.insertUserMessage(userMessageId, conversationId, promptText);

    const mq = await ManagedQuery.create(
      config,
      conversationId,
      config.cwd,
      sessionId,
      promptText,
    );

    activeQueries.set(conversationId, mq);

    // done always settles, even when the terminal write throws.
    void mq.done.finally(() => {
      activeQueries.delete(conversationId!);
    });

    return { conversationId, messageId: mq.id };
  }

  return { runPrompt, stop, isRunning, abortAllAndWait };
}

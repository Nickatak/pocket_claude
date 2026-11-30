/**
 * Tracks active ManagedQueries by conversation, so the stop route and the
 * shutdown handler can find them. It starts prompts, stops them, and
 * aborts them all at shutdown. The message lifecycle, its database writes
 * and its SSE event belong to ManagedQuery.
 *
 * Only one prompt runs at a time per conversation. New prompts to a
 * conversation that already has an active ManagedQuery are rejected.
 *
 * A factory rather than module state: server startup creates the one real
 * process manager with the SDK and the phone system prompt, and each test
 * creates its own with a fake SDK, a short timeout and an empty map.
 */

import { randomUUID } from "crypto";
import * as repository from "../db/repository";
import { ManagedQuery, type ManagedQueryConfig } from "./managed_query";
import { ConversationBusyError, ConversationNotFoundError } from "./prompt_errors";

const TITLE_MAX_LEN = 40;

/** Where prompts run when DEFAULT_CWD is not set. */
const FALLBACK_CWD = "/home/nick/learning/social_media";

export interface ProcessManagerConfig extends ManagedQueryConfig {
  /** The directory every prompt runs in. */
  cwd: string;
}

export interface ProcessManager {
  runPrompt(
    conversationId: string | undefined,
    promptText: string,
  ): Promise<{ conversationId: string; messageId: string }>;
  stop(conversationId: string): boolean;
  isRunning(conversationId: string): boolean;
  abortAllAndWait(): Promise<void>;
}

/** The working directory for prompts: DEFAULT_CWD, or the fallback. */
export function resolveCwd(env: NodeJS.ProcessEnv): string {
  return env.DEFAULT_CWD || FALLBACK_CWD;
}

function deriveTitle(promptText: string): string {
  const flat = promptText.replace(/\s+/g, " ").trim();
  if (flat.length <= TITLE_MAX_LEN) return flat;

  return flat.slice(0, TITLE_MAX_LEN - 1).trimEnd() + "…";
}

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

  /**
   * Abort every active ManagedQuery and wait for each one to finish
   * its terminal write. Used by the signal handler so partial state and
   * stopped/error transitions land before the connection pool drains.
   */
  async function abortAllAndWait(): Promise<void> {
    const all = Array.from(activeQueries.values());
    for (const mq of all) mq.stop();
    await Promise.all(all.map((mq) => mq.done));
  }

  async function runPrompt(
    conversationId: string | undefined,
    promptText: string,
  ): Promise<{ conversationId: string; messageId: string }> {
    if (!conversationId) {
      conversationId = randomUUID();
      await repository.createConversation(conversationId, config.cwd, deriveTitle(promptText));
    } else {
      if (activeQueries.has(conversationId)) {
        throw new ConversationBusyError();
      }

      // Checked before any write: an unknown ID would otherwise update no
      // rows and then fail the user message's foreign key.
      if (!(await repository.getConversation(conversationId))) {
        throw new ConversationNotFoundError(conversationId);
      }

      await repository.updateConversationStatus(conversationId, "running");
    }

    const userMessageId = randomUUID();
    await repository.insertUserMessage(userMessageId, conversationId, promptText);

    const conversation = await repository.getConversation(conversationId);
    const resumeSessionId = conversation?.sessionId ?? undefined;

    const mq = await ManagedQuery.create(
      config,
      conversationId,
      config.cwd,
      resumeSessionId,
      promptText,
    );

    activeQueries.set(conversationId, mq);

    // Cleanup on terminal: remove from active map. Use done (not fin) so
    // stop()/error paths also clean up.
    void mq.done.finally(() => {
      activeQueries.delete(conversationId!);
    });

    return { conversationId, messageId: mq.id };
  }

  return { runPrompt, stop, isRunning, abortAllAndWait };
}

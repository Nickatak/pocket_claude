/**
 * The HTTP routes for conversations: REST for commands and catch-up, SSE
 * for the terminal event.
 *
 * Handlers validate input and hand off: data access to the repository,
 * prompts and stops to the process manager. They import no database code
 * directly.
 *
 * The process manager is handed in rather than imported, so tests can
 * build these routes around one that runs a fake SDK.
 */

import { Router, type Request, type Response } from "express";
import * as repository from "../db/repository";
import { subscribe } from "../sse/emitter";
import type { ProcessManager } from "../sdk/process-manager";
import type { SSEEvent } from "../sse/types";
import { isConversationId, promptHttpError } from "./http_errors";

export function conversationRouter(processManager: ProcessManager): Router {
  const router = Router();

  /**
   * Every route with an :id needs a conversation ID, which is a UUID. Anything
   * else names no conversation, so it is a 404 here rather than a Postgres
   * error further down. Starting a conversation has its own route
   * (POST /new/messages), so "new" is never an :id.
   */
  router.param("id", (_req, res, next, id: string) => {
    if (isConversationId(id)) {
      next();

      return;
    }

    res.status(404).json({ error: `Conversation not found: ${id}` });
  });

  /** The sidebar list: the 50 most recently sent-to conversations. */
  router.get("/", async (_req, res) => {
    try {
      const rows = await repository.listConversations();
      res.json(rows);
    } catch (error) {
      console.error("Failed to list conversations:", error);
      res.status(500).json({ error: "Failed to list conversations" });
    }
  });

  /**
   * Every message in a conversation. This is also the catch-up path: the
   * phone re-renders from it whenever the event stream may have missed
   * something. An unknown conversation returns an empty list.
   */
  router.get("/:id/messages", async (req, res) => {
    try {
      const conversationId = req.params.id as string;
      const rows = await repository.getMessages(conversationId);
      res.json(rows);
    } catch (error) {
      console.error("Failed to get messages:", error);
      res.status(500).json({ error: "Failed to get messages" });
    }
  });

  /**
   * Start a prompt: in a new conversation when conversationId is undefined,
   * otherwise in that one. Each kind of failure gets its own status code
   * (see promptHttpError).
   */
  async function startPrompt(
    conversationId: string | undefined,
    req: Request,
    res: Response,
  ): Promise<void> {
    try {
      const { message } = req.body;

      if (!message || typeof message !== "string") {
        res.status(400).json({ error: "message is required" });

        return;
      }

      const result = await processManager.runPrompt(conversationId, message);
      res.status(202).json(result);
    } catch (error) {
      console.error("Failed to run prompt:", error);

      const httpError = promptHttpError(error);

      res.status(httpError.status).json(httpError.body);
    }
  }

  /** Starts a conversation with its first prompt. Registered before /:id/messages, so "new" never reaches the :id check. */
  router.post("/new/messages", (req, res) => startPrompt(undefined, req, res));

  /** Sends a prompt to an existing conversation. */
  router.post("/:id/messages", (req, res) => startPrompt(req.params.id as string, req, res));

  /** Aborts the active prompt. Replies without waiting: the stopped bubble arrives through SSE or the next sync. */
  router.post("/:id/stop", (req, res) => {
    const conversationId = req.params.id as string;
    const stopped = processManager.stop(conversationId);

    if (stopped) {
      res.json({ ok: true });
    } else {
      res.status(404).json({ error: "No active prompt for this conversation" });
    }
  });

  /**
   * `running` if the conversation has an active prompt, otherwise its stored
   * status, plus the session ID. The phone does not call this.
   */
  router.get("/:id/status", async (req, res) => {
    const conversationId = req.params.id as string;
    const running = processManager.isRunning(conversationId);

    try {
      const conversation = await repository.getConversation(conversationId);

      if (!conversation) {
        res.status(404).json({ error: "Conversation not found" });

        return;
      }

      res.json({
        status: running ? "running" : conversation.status,
        sessionId: conversation.sessionId,
      });
    } catch (error) {
      console.error("Failed to get conversation status:", error);
      res.status(500).json({ error: "Failed to get status" });
    }
  });

  /**
   * SSE endpoint for the terminal message_transition event.
   *
   * The client opens this connection after a POST /messages and waits
   * for the single transition event. If the client disconnects, the SDK
   * keeps running - the result lands in the DB and the client can fetch
   * it via GET /messages on reconnect.
   */
  router.get("/:id/events", (req, res) => {
    const conversationId = req.params.id as string;

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    res.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);

    const unsubscribe = subscribe(conversationId, (event: SSEEvent) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    req.on("close", () => {
      unsubscribe();
    });
  });

  return router;
}

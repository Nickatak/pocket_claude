/**
 * One assistant-message lifecycle wrapping a single SDK Query.
 *
 * Surface to the rest of the app: status (running | success | stopped |
 * error), the final text, the error string, a stop() abort, and a
 * single fin() callback that fires once on terminal. Only the SDK's
 * result event is read: tool calls and intermediate turns are neither
 * stored nor sent to the phone.
 *
 * Owns:
 *   - The assistant message row in the DB (insert at construct, update
 *     at terminal)
 *   - The conversation's status + sessionId on terminal
 *   - One SSE message_transition event on terminal
 *
 * If the client is connected when the terminal event fires it sees the
 * SSE event live; if it's not, the DB has the same state and the REST
 * /messages endpoint serves it on reconnect.
 */

import { randomUUID } from "crypto";
import path from "path";
import { eq } from "drizzle-orm";
import { existsSync } from "fs";
import { getDb } from "../db/index";
import { conversations, messages } from "../db/schema";
import * as emitter from "../sse/emitter";
import { resultOutcome, type ResultEvent } from "./result_outcome";

/** How long a prompt may run before it is aborted and recorded as stopped. */
export const PROMPT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Every prompt runs on this model, pinned so the phone agent does not
 * change when the CLI's default does. Opus 5.5 needs Claude Code 2.1.280
 * or newer: an older CLI gets a 400 `claude_code_version_too_old` from
 * the API, which is why the SDK is pinned to a release that ships one.
 */
const MODEL = "claude-opus-5-5";

/**
 * Starts one SDK query and yields its events. In production this is the
 * SDK's own `query`; tests pass a fake that yields scripted events, throws,
 * or waits for the abort signal.
 */
export type RunQuery = (params: {
  prompt: string;
  options: Record<string, unknown>;
}) => AsyncIterable<{ type: string }>;

/**
 * What every ManagedQuery needs from outside: the SDK entry point, the
 * phone system prompt (sent as systemPrompt.append, so it coexists with
 * project-level CLAUDE.md files in any working directory), and the prompt
 * timeout. Passed in rather than imported or read at module load, so the
 * class can be tested without the SDK or config/CLAUDE.md.
 */
export interface ManagedQueryConfig {
  runQuery: RunQuery;
  systemPrompt: string;
  timeoutMs: number;
}

/**
 * Points the SDK at the glibc build of the CLI binary when it is installed.
 * The lockfile entries for the SDK's platform packages carry no libc field,
 * so `npm ci` in the image installs both the glibc and the musl package,
 * and the musl binary cannot run on the Debian base image. Some SDK
 * versions picked the musl one. 0.3.332 picks the glibc binary on its own,
 * so on that version this is redundant.
 */
const claudeGlibcBinary = path.resolve(
  __dirname,
  "..",
  "..",
  "node_modules",
  "@anthropic-ai",
  "claude-agent-sdk-linux-x64",
  "claude",
);
const pathToClaudeCodeExecutable = existsSync(claudeGlibcBinary)
  ? claudeGlibcBinary
  : undefined;

/**
 * ManagedQuery's own status. The terminal write stores `success` as
 * `complete` on the message and `idle` on the conversation
 * (docs/GLOSSARY.md, Status).
 */
export type Status = "running" | "success" | "stopped" | "error";

export class ManagedQuery {
  status: Status = "running";
  text: string | null = null;
  error: string | null = null;

  readonly id: string;
  readonly conversationId: string;
  private readonly config: ManagedQueryConfig;
  private readonly cwd: string;
  private readonly resumeSessionId?: string;
  private readonly abortController = new AbortController();
  private readonly timeoutId: NodeJS.Timeout;
  private finCallback: (() => void) | null = null;

  /** Resolves when the terminal write to DB has landed. */
  readonly done: Promise<void>;

  private constructor(
    config: ManagedQueryConfig,
    id: string,
    conversationId: string,
    cwd: string,
    resumeSessionId: string | undefined,
    prompt: string,
  ) {
    this.config = config;
    this.id = id;
    this.conversationId = conversationId;
    this.cwd = cwd;
    this.resumeSessionId = resumeSessionId;

    this.timeoutId = setTimeout(() => {
      this.abortController.abort();
    }, config.timeoutMs);

    // done never rejects, so shutdown and the process manager can await it
    // without a try/catch. A failure inside run() is logged here instead.
    this.done = this.run(prompt).catch((err) => {
      console.error(
        `ManagedQuery internal error for ${conversationId}:${id}:`,
        err,
      );
    });
  }

  /**
   * Create a running ManagedQuery: persist the assistant message row
   * and start driving the SDK Query. The conversation row is assumed to
   * already exist with status='running'.
   */
  static async create(
    config: ManagedQueryConfig,
    conversationId: string,
    cwd: string,
    resumeSessionId: string | undefined,
    prompt: string,
  ): Promise<ManagedQuery> {
    const id = randomUUID();

    await getDb().insert(messages).values({
      id,
      conversationId,
      role: "assistant",
      status: "running",
    });

    return new ManagedQuery(config, id, conversationId, cwd, resumeSessionId, prompt);
  }

  get inProgress(): boolean {
    return this.status === "running";
  }

  /** Calls fn once the query is terminal. Nothing calls this. */
  fin(fn: () => void): void {
    if (!this.inProgress) {
      fn();
    } else {
      this.finCallback = fn;
    }
  }

  /** Aborts the SDK query; run() records the prompt as stopped. */
  stop(): void {
    this.abortController.abort();
  }

  /**
   * Reads the SDK query up to its first result event, then makes the
   * terminal write. Every path ends in exactly one terminal write: success
   * or error from the result event, stopped when aborted, error when the
   * SDK throws or ends without a result event.
   */
  private async run(prompt: string): Promise<void> {
    // Starts as the resumed session, so a prompt that gets no result event
    // leaves the conversation's session ID as it was.
    let resultSessionId = this.resumeSessionId ?? "";

    try {
      // No auth here: the CLI subprocess inherits this process's
      // environment, CLAUDE_CODE_OAUTH_TOKEN included.
      const options: Record<string, unknown> = {
        model: MODEL,
        cwd: this.cwd,
        abortController: this.abortController,
        permissionMode: "bypassPermissions",
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: this.config.systemPrompt,
        },
        settingSources: ["project"],
      };

      if (this.resumeSessionId) {
        options.resume = this.resumeSessionId;
      }

      if (pathToClaudeCodeExecutable) {
        options.pathToClaudeCodeExecutable = pathToClaudeCodeExecutable;
      }

      console.log(
        `[mq] starting query conv=${this.conversationId} msg=${this.id} model=${MODEL} cwd=${this.cwd} hasResume=${!!this.resumeSessionId} hasGlibcPath=${!!pathToClaudeCodeExecutable}`,
      );

      const sdk = this.config.runQuery({ prompt, options });

      for await (const event of sdk) {
        if (event.type !== "result") continue;

        const resultEvent = event as ResultEvent & {
          session_id?: string;
          modelUsage?: Record<string, unknown>;
        };

        // The models that actually answered, so the logs show whether
        // the pin took effect, and the fields that mark a failure.
        console.log(
          `[mq] result conv=${this.conversationId} msg=${this.id} subtype=${resultEvent.subtype} is_error=${resultEvent.is_error} api_error_status=${resultEvent.api_error_status} terminal_reason=${resultEvent.terminal_reason} models=${Object.keys(resultEvent.modelUsage ?? {}).join(",")}`,
        );

        if (resultEvent.session_id) {
          resultSessionId = resultEvent.session_id;
        }

        const outcome = resultOutcome(resultEvent);

        if (outcome.status === "success") {
          this.text = outcome.text;
          this.status = "success";
        } else {
          this.error = outcome.error;
          this.status = "error";
        }

        break;
      }
    } catch (err) {
      console.error(
        `[mq] caught error conv=${this.conversationId} msg=${this.id} aborted=${this.abortController.signal.aborted}:`,
        err,
      );

      if (this.abortController.signal.aborted) {
        this.status = "stopped";
      } else {
        this.status = "error";
        this.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(this.timeoutId);

      if (this.status === "running") {
        // The SDK ended without a result event. Recorded as an error so the
        // message never stays running.
        this.status = "error";
        this.error = "Query ended without a terminal result event";
      }

      await this.persistTerminal(resultSessionId);
      this.finCallback?.();
    }
  }

  /**
   * The terminal write: the message's status and content, the
   * conversation's status and session ID, then the SSE event. updated_at is
   * left alone, so the sidebar stays ordered by when prompts were sent.
   */
  private async persistTerminal(sessionId: string): Promise<void> {
    const finalContent =
      this.status === "success"
        ? this.text ?? ""
        : this.status === "error"
          ? `Error: ${this.error ?? "unknown"}`
          : "(stopped)";

    // run()'s finally block has already replaced "running"; the cast tells
    // TypeScript so.
    const terminal = this.status as Exclude<Status, "running">;
    const dbStatus: "complete" | "stopped" | "error" =
      terminal === "success" ? "complete" : terminal;

    await getDb()
      .update(messages)
      .set({ status: dbStatus, content: finalContent })
      .where(eq(messages.id, this.id));

    const conversationStatus: "idle" | "stopped" | "error" =
      terminal === "success" ? "idle" : terminal;

    const updates: Record<string, unknown> = { status: conversationStatus };
    if (sessionId) updates.sessionId = sessionId;

    await getDb()
      .update(conversations)
      .set(updates)
      .where(eq(conversations.id, this.conversationId));

    emitter.emit(this.conversationId, {
      type: "message_transition",
      messageId: this.id,
      status: dbStatus,
      content: finalContent,
    });
  }
}

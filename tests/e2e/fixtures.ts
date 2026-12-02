/**
 * The app as the phone reaches it, started fresh for each end-to-end test.
 *
 * The phone loads the page over plain HTTP from a Tailscale address, which
 * is not a secure context, so the browser withholds the APIs it reserves
 * for HTTPS (crypto.randomUUID among them). localhost counts as secure, so
 * the app listens on this machine's first non-loopback IPv4 address and
 * the page is opened there. openApp() checks the page really is insecure.
 *
 * Each worker has its own database (tests/db/test_database.ts), emptied
 * before every test. The SDK is a ScriptedSdk: every prompt waits until the
 * test replies to it or the app aborts it.
 */

import { test as base, expect, type Page } from "@playwright/test";
import { randomUUID } from "crypto";
import { createServer, type Server } from "http";
import { networkInterfaces } from "os";
import { sql } from "drizzle-orm";
import { buildApp } from "../../src/app";
import { closeDb, getDb, runMigrations } from "../../src/db/index";
import { conversations, messages } from "../../src/db/schema";
import { createProcessManager, type ProcessManager } from "../../src/sdk/process-manager";
import type { RunQuery, SessionExists } from "../../src/sdk/managed_query";
import { createTestDatabase } from "../db/test_database";

type SdkEvent = { type: string } & Record<string, unknown>;

/** One prompt the app handed the SDK, held until the test answers it. */
export class PendingPrompt {
  private resolveResult: (event: SdkEvent) => void = () => {};
  private readonly result = new Promise<SdkEvent>((resolve) => (this.resolveResult = resolve));

  constructor(
    readonly prompt: string,
    readonly options: Record<string, unknown>,
    private readonly onReply: () => void,
  ) {}

  reply(text: string): void {
    this.onReply();
    this.resolveResult({ type: "result", subtype: "success", is_error: false, result: text });
  }

  /** Yields the reply, or throws on abort the way the real SDK does. */
  async *events(): AsyncGenerator<SdkEvent> {
    const signal = (this.options.abortController as AbortController).signal;

    const aborted = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("Operation aborted")));
    });

    yield await Promise.race([this.result, aborted]);
  }
}

/**
 * Stands in for the SDK's query() and getSessionInfo(). Prompts are taken
 * in the order the app sent them. A session has a transcript once a prompt
 * in it has been answered. On dock01, a first prompt stopped about 6
 * seconds in left no transcript, so a stopped prompt here leaves none.
 */
export class ScriptedSdk {
  private readonly prompts: PendingPrompt[] = [];
  private readonly sessionsWithTranscripts = new Set<string>();
  private taken = 0;
  private wakeWaiters: (() => void)[] = [];

  readonly runQuery: RunQuery = (params) => {
    const session = params.options.sessionId ?? params.options.resume;

    const pending = new PendingPrompt(params.prompt, params.options, () => {
      if (typeof session === "string") this.sessionsWithTranscripts.add(session);
    });

    this.prompts.push(pending);

    for (const wake of this.wakeWaiters.splice(0)) wake();

    return pending.events();
  };

  readonly sessionExists: SessionExists = async (sessionId) => this.sessionsWithTranscripts.has(sessionId);

  /** How many prompts the app has sent. */
  get count(): number {
    return this.prompts.length;
  }

  /** The next prompt the app sends, waiting for it if it hasn't arrived. */
  async nextPrompt(): Promise<PendingPrompt> {
    while (this.prompts.length <= this.taken) {
      await new Promise<void>((resolve) => this.wakeWaiters.push(resolve));
    }

    return this.prompts[this.taken++];
  }
}

export interface RunningApp {
  url: string;
  sdk: ScriptedSdk;
  processManager: ProcessManager;

  /** Cuts every open connection, as a server going away does, while still listening. */
  dropConnections(): void;
}

function nonLoopbackAddress(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }

  throw new Error("No non-loopback IPv4 address: the app can't be served as the phone sees it");
}

function listen(server: Server, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);

    server.listen(0, host, () => {
      const address = server.address();

      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("The server has no port"));
    });
  });
}

interface Fixtures {
  app: RunningApp;

  /** When the Claude token expires, as the server is configured. Null: not configured. */
  tokenExpiresAt: Date | null;
}

export const test = base.extend<Fixtures, { database: void }>({
  database: [
    async ({}, use) => {
      const database = await createTestDatabase();

      await runMigrations();
      await use();
      await closeDb();
      await database.drop();
    },
    { scope: "worker", auto: true },
  ],

  tokenExpiresAt: [null, { option: true }],

  app: async ({ tokenExpiresAt }, use) => {
    await getDb().execute(sql`TRUNCATE messages, conversations`);

    const sdk = new ScriptedSdk();

    const processManager = createProcessManager({
      runQuery: sdk.runQuery,
      sessionExists: sdk.sessionExists,
      systemPrompt: "phone system prompt for tests",
      timeoutMs: 60_000,
      cwd: "/work/dir",
    });

    const server = createServer(buildApp({ processManager, tokenExpiresAt }));
    const host = nonLoopbackAddress();
    const port = await listen(server, host);

    await use({
      url: `http://${host}:${port}`,
      sdk,
      processManager,
      dropConnections: () => server.closeAllConnections(),
    });

    // An open event stream would hold close() forever.
    await processManager.abortAllAndWait();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  },
});

/**
 * Opens the page the way the phone does on launch, with the conversation it
 * remembered in localStorage, if any. The ID is set only on the first load,
 * so a reload keeps whatever the page itself saved.
 */
export async function openApp(page: Page, app: RunningApp, savedConversationId?: string): Promise<void> {
  if (savedConversationId) {
    await page.addInitScript((id) => {
      if (!sessionStorage.getItem("e2e_seeded")) {
        localStorage.setItem("rc_conversation_id", id);
        sessionStorage.setItem("e2e_seeded", "1");
      }
    }, savedConversationId);
  }

  await page.goto(app.url);

  expect(await page.evaluate(() => window.isSecureContext), "the page must load as the phone's does, outside a secure context").toBe(false);
}

export interface SeedMessage {
  role: "user" | "assistant";
  status?: "running" | "complete" | "stopped" | "error";
  content: string | null;
}

/**
 * Writes a conversation and its messages straight to the database, for
 * tests about what the page shows rather than how the rows got there.
 * Messages are a second apart, in the order given.
 */
export async function seedConversation(seed: {
  title: string | null;
  status?: "idle" | "running" | "stopped" | "error";
  updatedAt?: Date;
  messages?: SeedMessage[];
}): Promise<string> {
  const id = randomUUID();
  const start = Date.now() - 60_000;

  await getDb()
    .insert(conversations)
    .values({ id, title: seed.title, sessionId: randomUUID(), status: seed.status ?? "idle", updatedAt: seed.updatedAt ?? new Date() });

  for (const [index, message] of (seed.messages ?? []).entries()) {
    await getDb()
      .insert(messages)
      .values({
        id: randomUUID(),
        conversationId: id,
        role: message.role,
        status: message.status ?? "complete",
        content: message.content,
        createdAt: new Date(start + index * 1000),
      });
  }

  return id;
}

/** The page's controls, by what the phone shows. */
export function ui(page: Page) {
  return {
    input: page.getByPlaceholder("Send a message..."),
    send: page.locator("#send-btn"),
    stop: page.locator("#stop-btn"),
    messages: page.locator("#messages .message"),
    userMessages: page.locator(".message.user"),
    assistantMessages: page.locator(".message.assistant"),
    sidebar: page.locator("#sidebar"),
    sidebarOpen: page.locator("#sidebar-btn"),
    sidebarClose: page.locator("#sidebar-close-btn"),
    conversationItems: page.locator(".conv-item"),
    newChat: page.locator("#new-chat-btn"),
    banner: page.locator("#token-banner"),
  };
}

export { expect };

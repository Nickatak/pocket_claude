# Glossary

Several ordinary words in this codebase name two or three different things:
"query", "message", "status", "result", "session". This file pins down which
is which. Where a word is ambiguous in a sentence, use the qualified name
given here (say "SDK query" or "ManagedQuery", not "query").

Abbreviations used below: SDK (Software Development Kit, here
`@anthropic-ai/claude-agent-sdk`), CLI (Command-Line Interface, here the
Claude Code binary the SDK runs), SSE (Server-Sent Events), PWA (Progressive
Web App), DOM (Document Object Model).

## Query

- **SDK query** - one call to the SDK's `query()`. It spawns one CLI
  subprocess and returns a `Query`, an async generator of SDK events (see
  Event). The app makes one per prompt.
- **ManagedQuery** - `src/sdk/managed_query.ts`. The app's wrapper around
  one SDK query, and the owner of one assistant message from its insert to
  its terminal write: the abort controller, the timeout, reading the result
  event, the terminal write, and the SSE event. One per prompt. Its log lines
  are tagged `[mq]`.
- **RunQuery** - the type of the function a ManagedQuery calls to start an
  SDK query. Production hands in the SDK's `query`; tests hand in a fake.
- **database query** - a SQL statement. To avoid a third "query", call these
  database reads and writes.

## Prompt

- **prompt (the text)** - what Nick types. It arrives in the `message` field
  of the POST body (the HTTP field is named `message`, not `prompt`), is
  stored as the user message's content, and is passed to the SDK query as
  `prompt`.
- **prompt (the unit of work)** - one send, from the POST to the terminal
  write: one user message, one assistant message, one ManagedQuery, one SDK
  query. This is the sense in "one prompt at a time per conversation", "the
  per-prompt timeout" (`PROMPT_TIMEOUT_MS`, 10 minutes), "active prompt" and
  `runPrompt()`.
- **phone system prompt** - `config/CLAUDE.md`, appended to Claude Code's
  own system prompt on every SDK query. Built by `make sync-claude` from the
  desktop output style plus `config/phone-additions.md`, and read once at
  startup. Unrelated to the prompt Nick types.

## Message

- **message** - a row in the `messages` table, with role `user` or
  `assistant`. This is the default meaning.
- **user message** - the prompt text, written once with status `complete`
  by `insertUserMessage()`. It has no lifecycle.
- **assistant message** - inserted `running` by `ManagedQuery.create()`,
  then updated exactly once, at the terminal write. This is the message
  with a lifecycle.
- **`message` (HTTP field)** - the prompt text in a POST body.
- **`/messages` routes** - `GET` reads a conversation's message rows;
  `POST` sends a prompt.
- **SDK message** - the SDK's own name (`SDKMessage`) for each item a
  `Query` yields. This codebase calls these SDK events, and so should you.
  They are never stored.

## Event

- **SDK event** - one item yielded by an SDK query (SDK type `SDKMessage`).
  ManagedQuery skips every event before the first result event and ignores
  everything after it.
- **result event** - the SDK event with `type: "result"` (SDK type
  `SDKResultMessage`). It carries `result` (the reply text), `subtype` and
  `is_error`.
- **SSE event** - something pushed to the browser over `GET /:id/events`.
  There are two kinds: `connected` when the stream opens, and
  `message_transition`.
- **`message_transition`** - the single SSE event per assistant message,
  sent at the terminal write with the message's terminal status and
  content. The only transition it reports is running to terminal; nothing is
  sent when a message starts.

## Result, outcome, success

- **`result`** has three meanings: the result event; the `result` field
  inside it (the reply text, or the failure text when `is_error` is set);
  and, in `routes/conversations.ts`, the `{ conversationId, messageId }`
  that `runPrompt()` returns.
- **outcome** - the verdict `resultOutcome()` reaches on a result event: a
  success with text, or an error with the SDK's message plus diagnostics.
- **`success`** - as the SDK's `subtype`, it does **not** mean the prompt
  worked: a failed API call arrives as `subtype: "success"` with
  `is_error: true`. As a ManagedQuery status, it does mean it worked.

## Status

The one lifecycle has three vocabularies. One row is one moment:

| ManagedQuery.status (memory) | message status (DB and SSE) | conversation status (DB) |
|------------------------------|-----------------------------|--------------------------|
| `running`                    | `running`                   | `running`                |
| `success`                    | `complete`                  | `idle`                   |
| `stopped`                    | `stopped`                   | `stopped`                |
| `error`                      | `error`                     | `error`                  |

- A user message is always `complete`.
- A conversation is created `running`, because it is only ever created
  together with its first prompt. The schema default `idle` is never used
  on insert; `idle` only appears after a prompt succeeds.

## Lifecycle

- **running** - a stored status. A running message has had no terminal
  write yet. A running conversation has a prompt in flight, according to
  the database.
- **active** - present in the process manager's in-memory map
  (`activeQueries`). The busy check (409) and the stop route read the map,
  not the database. The two usually agree. They disagree briefly at both
  ends of a prompt: the conversation is set `running` before its
  ManagedQuery enters the map, and it stays in the map until just after
  the terminal write.
- **terminal** - any status other than `running`.
- **terminal write** - `persistTerminal()`: the one update to the assistant
  message and its conversation, followed by the `message_transition` emit.
  It is not the SDK's `terminal_reason` field, which is the SDK's own reason
  its agent loop ended and is only copied into error text.
- **stop** - the user action (the stop button, `POST /:id/stop`) and
  `ManagedQuery.stop()`.
- **abort** - the mechanism, `AbortController.abort()`. Stop, the timeout
  and shutdown all abort, and all three are recorded as `stopped`. So
  `stopped` does not mean Nick pressed stop. The content says `(stopped)`.
- **orphaned run** - a message and conversation left `running` by a server
  process that died without its shutdown handler. `stopOrphanedRuns()`
  marks them `stopped` at startup, with content `(stopped: server
  restarted)` (`ORPHANED_RUN_CONTENT`).
- **run** - one prompt's execution, in `runPrompt()`, `ManagedQuery.run()`,
  "orphaned run" and shutdown's "SDK runs". It is not a stored entity.
- **done** - the ManagedQuery promise that resolves after the terminal
  write. Shutdown and the process manager wait on it.

## Conversation and session

- **conversation** - a row in `conversations`, shown as one sidebar entry.
  It holds the title, the session ID and a status.
- **session / session ID** - the Claude Code session: the transcript the CLI
  keeps under the mounted `~/.claude`. Its ID is a UUID the app chooses when
  it creates the conversation, stored as `conversations.session_id` and never
  changed. Each prompt asks the SDK (`getSessionInfo`) whether a transcript
  exists under that ID: if not, the prompt starts the session with it
  (`sessionId`); if so, it continues it (`resume`). The CLI writes the
  transcript only once a prompt has got some way: a first prompt stopped
  about 6 seconds in on dock01 left none, and the next prompt started the
  session afresh under the same ID without the stopped exchange. A first
  prompt stopped or failing after the model has answered is resumed like
  any other. There are no HTTP or login sessions in this app.

## Process, agent, client

- **process manager** - `src/sdk/process-manager.ts`. Despite the name it
  manages ManagedQueries, not OS processes. It holds the map of active
  ManagedQueries per conversation, runs `runPrompt()` (conversation row,
  user message, ManagedQuery), and provides `stop()` and
  `abortAllAndWait()` for the stop route and shutdown.
- **CLI subprocess** - the real OS process: the Claude Code binary the SDK
  spawns for each SDK query. Apart from the server, it is the only process
  in the app.
- **agent** - Claude Code running in the CLI subprocess, doing the work
  with `bypassPermissions` in the working directory. "The phone agent"
  means this.
- **server** - the Express app (`src/`).
- **client** - the PWA in the phone's browser (`public/`).

## Frontend

- **bubble** - the DOM element for one message (`.message.user` or
  `.message.assistant`). An assistant bubble also has its message's status
  as a CSS class.
- **running bubble** - an assistant bubble with class `running`, showing
  "Thinking..." and animated dots. The frontend's busy check asks whether
  a running bubble is on screen; it does not call the API.
- **sync** - `syncConversationState()`: re-fetch `GET /messages` and
  re-render the whole conversation. This is how the client catches up. The
  screen is replaced only once the fetch succeeds, and only if no newer sync
  or New Chat has started since (`syncGeneration`).
- **late-subscriber gap** - an SSE event emitted while no client is
  subscribed is dropped. Sync covers it.
- **apply terminal** - `applyTerminal()`: fill a running bubble from a
  `message_transition`. It does nothing if the bubble is already terminal.

## Smaller terms

- **working directory** - every SDK query runs in `DEFAULT_CWD`, or in
  `FALLBACK_CWD` when that is unset.
- **title** - the first prompt with whitespace collapsed, cut to 40
  characters, and ending in an ellipsis when cut.
- **`new`** - in `POST /new/messages`, a fixed path segment, never a
  conversation ID (`:id` must be a UUID).
- **token** - in this app, the `claude setup-token` token in
  `CLAUDE_CODE_OAUTH_TOKEN`, with its end date in `CLAUDE_TOKEN_EXPIRES_AT`.
  It has nothing to do with model tokens; "token streaming" in
  ARCHITECTURE.md means streaming text deltas, which the app does not do.
- **config (injected)** - `ManagedQueryConfig` and `ProcessManagerConfig`:
  the outside world (the SDK entry point, the transcript lookup
  `SessionExists`, the phone system prompt, the timeout, the working
  directory), handed in so tests can swap in fakes.

# Pocket Claude v2 - Architecture

## Problem

Claude Code's harness (tools, file access, system prompts, memory) is what makes it
better than claude.ai - not the model. claude.ai doesn't let you use your own harness.
This project pipes prompts from a phone directly into Claude Code, leveraging the
existing Claude Max subscription instead of paying for API access.

## Constraints

- No API costs - uses the Claude Agent SDK against a Max subscription
- Single user (Nick), by design. v1 also served family members, with
  per-device auth and sandboxes; v2 dropped all of that and will not bring it
  back
- All devices on Tailscale - networking is solved
- The app host must be up to use the service (no remote wake, no cloud fallback)
- One instance, permanently. The app is never scaled horizontally: it runs
  behind no load balancer, and no second copy ever runs against the same
  database. Several parts depend on this: the one-prompt-per-conversation
  rule and the stop route read an in-memory map of active prompts; the SSE
  emitter is in memory, so an event reaches only clients connected to the
  process that ran the prompt; the startup sweep marks every `running` row
  `stopped`; and migrations run at startup
- Text-first. The phone is for conversation: answers, web searches, and
  fetches through passthrough. It is not a remote control for a machine.
  This scope is what lets the app run on dock01, a much smaller machine
  than the workstation the project started on. The agent still has Claude
  Code's full tool set, file writes included, but it can reach only the
  container's mounts (see Volume mounts)

## Architecture

Two Proxmox VMs on a private lab subnet (`10.20.0.0/24`):

- **dock01** (`10.20.0.110`) - runs the app container. Single Docker host, and a
  node on the tailnet.
- **pg01** (`10.20.0.120`) - runs Postgres 17. Lab-subnet only, no public exposure.

```
Phone (browser, PWA)
  |  HTTP on port 9800, inside the Tailscale tunnel
  v
dock01: app container (serves UI + runs SDK queries)
  |  spawns                     |  Postgres connection
  v                             v
Claude Agent SDK             pg01: Postgres 17
(native CLI subprocess,       (pocket_claude DB,
 host fs via bind mounts)      owned by pocket_claude_app role)
```

There is no relay. There is no separate worker. dock01 serves the frontend,
handles requests, runs the SDK, and persists state to pg01. The container
restarts on its own (`restart: unless-stopped`).

The app speaks plain HTTP. Nothing terminates TLS in front of it; the
encryption is Tailscale's.

### Why not a relay?

v1 ran the SDK on a desktop PC and used a Pixel 3a as an always-on relay between
the phone and that PC. The reasoning was that the phone needed a stable endpoint
to connect to. But:

- The machine running the SDK has to be on anyway
- All devices are already on Tailscale (stable IPs, direct connectivity)
- The relay added a WebSocket protocol, auth layer, and message routing that
  only existed because of the two-machine split
- No value in showing "PC offline" on a relay when the alternative is just
  a browser connection error (same information)

The Pixel solved a networking problem that Tailscale already solves.

## Protocol

Not token-streaming. The v1 approach of streaming every text delta to the phone
caused constant scroll reflow on a small screen and was actively unpleasant to use.

Tool activity is not surfaced either. An earlier v2 build streamed tool events
to the phone as cards and stored them in a `tool_events` table; that was cut
when the SDK orchestration was simplified to `ManagedQuery` (migration
`0002` drops the table). The phone sees "Thinking..." and then the final text.

### Durable execution

SDK calls are durable - the server owns execution from the moment it accepts a prompt.
The client does not need to stay connected.

- An assistant message row is inserted with status `running` before the SDK starts
- When the SDK finishes, the row is updated once with its terminal status and content
- If the client is connected at that moment, it gets the terminal state over SSE
- If it is not, the same state is in the DB and `GET /messages` serves it on reconnect

Nothing is written between those two points. There is no partial text and no
record of intermediate turns.

### Message lifecycle

Each assistant message is `running`, then exactly one of:

| Status     | When                                                                | Stored content                                |
|------------|---------------------------------------------------------------------|-----------------------------------------------|
| `complete` | SDK returned a `result` event with subtype success and no `is_error` | The result text                               |
| `error`    | SDK returned a non-success result or one flagged `is_error`, or threw | `Error: <message> [subtype=..., ...]`         |
| `stopped`  | The query was aborted                                               | `(stopped)`                                   |

A failed API call (a missing model, a rejected request) arrives as subtype
`success` with `is_error: true`, so the subtype alone cannot be trusted.
`resultOutcome()` in `src/sdk/result_outcome.ts` makes the call. An error
keeps the SDK's own message word for word, so the phone shows what went
wrong, followed by the subtype, `api_error_status` and `terminal_reason` when
the SDK sent them.

A query is aborted by the stop endpoint, by the 10-minute per-prompt timeout,
or by server shutdown. All three go through the same `AbortController`, so a
timed-out prompt is recorded as `stopped`, not `error`. The app saves nothing
the agent did before the abort. Claude Code's own transcript may have kept it,
depending on how far the prompt got (docs/GLOSSARY.md, session).

The conversation row carries its own status (`idle | running | stopped | error`)
and is updated in the same terminal write.

A process killed without its shutdown handler (SIGKILL, OOM, power loss)
never makes that write, so its rows stay `running`. At startup, after
migrations and before listening, `stopOrphanedRuns()` in `repository.ts`
marks every `running` message `stopped` with content
`(stopped: server restarted)`, and every `running` conversation `stopped`.
Nothing is running at that point, so any `running` row is one of these. This
relies on the one-instance constraint: a second server would have its live
prompts marked stopped.

### API

All routes are under `/api/conversations`.

| Route                  | Purpose                                                        |
|------------------------|----------------------------------------------------------------|
| `GET /`                | List conversations, most recently updated first (max 50)       |
| `GET /:id/messages`    | All messages in a conversation - also the catch-up path        |
| `POST /new/messages`   | Start a conversation with its first prompt. Returns `202` with `conversationId` and the assistant `messageId` |
| `POST /:id/messages`   | Send a prompt to an existing conversation. Same `202` response |
| `POST /:id/stop`       | Abort the running prompt. `404` if none is running             |
| `GET /:id/events`      | SSE stream for the conversation                                |

Only one prompt runs at a time per conversation. A second `POST` while one is
active is rejected with `409`.

`:id` must be a UUID: anything else gets `404` on every route, before any
database call. A prompt `POST` fails with `400` when `message` is missing,
`404` when the conversation does not exist (checked before anything is
written), `409` when it already has a running prompt, and `500` for anything
else, with the underlying message in `error` so the phone shows the real
reason. The mapping is `promptHttpError()` in `src/routes/http_errors.ts`.

One route sits outside that prefix: `GET /api/token-expiry` returns
`{ state, expiresAt, daysLeft }` for the Claude token, with `state` one of
`unknown | ok | expiring | expired` (see Auth).

### Transport

**SSE (Server-Sent Events)** for server-to-client push. SSE is just an HTTP
response that doesn't close - the server holds the connection open and pushes lines of
text as events happen. The browser has a built-in `EventSource` API for it (no library).

The stream carries a `connected` event on open and then one event type:

```json
{ "type": "message_transition", "messageId": "...", "status": "complete | stopped | error", "content": "..." }
```

```
Client                              Server
  |                                   |
  |--- POST /messages (prompt) ------>|  (inserts rows, starts SDK, returns 202)
  |--- GET /messages ---------------->|  (render current state)
  |--- GET /events (SSE) ------------>|  (connection stays open)
  |<--- message_transition -----------|  (terminal status + full content)
  |                                   |
  (if client disconnects, server keeps running - result lands in DB)
  (if client reconnects, GET /messages catches up)
```

**Why not WebSocket?** WebSocket is bidirectional, which we don't need. The v1 relay
required bidirectional communication between two servers. This is simpler: the client
sends commands via POST, watches results via SSE, and catches up via GET. Three
standard HTTP patterns instead of a stateful protocol.

### The late-subscriber gap

The SSE emitter (`src/sse/emitter.ts`) is in-memory pub/sub. If no client is
subscribed when the `message_transition` fires, the event is dropped. There is
no replay buffer and no `Last-Event-ID` support.

The client covers this by pulling full state from the DB instead of trusting
the stream: `syncConversationState()` in `public/app.js` re-fetches
`GET /messages` and re-renders the conversation after every POST, when a
conversation is opened, on `visibilitychange` when a running bubble is on
screen (mobile browsers suspend backgrounded tabs and kill the EventSource),
and when the EventSource reconnects on its own with a running bubble on
screen. A reconnect means the server went away, and a restarted server marks
the prompts it lost as stopped without sending any event.

With one terminal event per message this is sufficient for correctness. The
cost is a full re-fetch and re-render each time. A sync replaces the screen
only after its fetch succeeds, and only if no newer sync or New Chat has
started since, so a slow or failed fetch never blanks or mixes conversations.

## Container Strategy

`docker-compose.yml` is the prod stack on dock01: just the app, talking to
external pg01 via `DATABASE_URL` in `.env`.

`docker-compose.dev.yml` is dev-only infrastructure: a local Postgres 17
container for iteration. The two files never merge - each is `up`/`down`
independently. Daily dev loop is `make db-up` then `make dev` (tsx watch
on the host, connecting to the local dev DB).

### Why Docker?

- `restart: unless-stopped` means the service survives reboots and crashes
- The image is built in two stages: TypeScript compiles inside the builder
  stage, and the runtime stage ships `dist/`, production `node_modules`,
  `public/` and `drizzle/` - the host needs no Node toolchain
- No manual process management, no systemd unit files for the app

### Volume mounts

The agent can reach only what is bind-mounted in:

- the one project directory the agent runs in (`DEFAULT_CWD`)
- `~/.claude` and `~/.claude.json` (Claude Code config, memory, and the
  session transcripts that `resume` reads)
- `./config` read-only (the phone system prompt)

`DEFAULT_CWD` is a directory of its own outside the checkout, so phone
sessions do not see the repo's files or git state. Claude Code files a
project's memory and session transcripts under `~/.claude/projects/` in a
folder named from the working directory's path. Changing `DEFAULT_CWD`
therefore needs that folder renamed to the new path's name in the same
deploy; otherwise the transcript lookup no longer finds the stored sessions,
so conversations lose their history, and the memory stops loading.

The agent runs with `bypassPermissions`. The container boundary limits its
filesystem reach to those mounts; its network access is not restricted.

The boundary is deliberate. The writable mounts let the agent patch
dock01's own Claude config from the phone. Nothing else on dock01 is
reachable: not this app's checkout, `.env` or compose file, not the other
services, not the Docker socket, and the image has no SSH client. A setup
that would let the agent act on the host (a sidecar with host access) was
considered and declined, because changing the host from a phone over a thin
remote connection was judged too permissive.

### Image contents

- Node.js 24 (`node:24.15.0-slim` base)
- Git, curl, jq, ripgrep (the agent shells out to these)
- Claude Code CLI (`@anthropic-ai/claude-code`, installed globally for a shell
  in the container, pinned to the version the SDK bundles; the SDK runs its
  own copy)
- App's production `node_modules` (`npm ci`, then `npm prune --omit=dev`)
- `drizzle/` migration files (so migrate-at-startup finds them)

The container runs as UID 1000 because Claude Code refuses
`bypassPermissions` as root.

## UI

Mobile-first PWA. Phone is the primary (and probably only) client. Vanilla
JS, no framework, no build step. Markdown in assistant messages is rendered
by `renderMarkdown()` in `public/markdown.js`: `marked` turns it into HTML and
DOMPurify sanitises that before it goes into the page. Replies can carry text
from any page the agent fetched, and marked alone passes raw HTML through and
turns `[x](javascript:...)` into a live link, so without the sanitiser a reply
could run script with access to the prompt API. Both libraries are ordinary
pinned dependencies, served by the app at `/vendor/marked.min.js` and
`/vendor/purify.min.js` from `node_modules`; nothing loads from a CDN.

### Message rendering

- **User messages**: appear once the server has accepted the prompt and the
  conversation is re-read; if the send fails, the text goes back into the input
- **While processing**: animated "Thinking..." bubble
- **Assistant response**: renders once, complete, when the SDK finishes
- **No token streaming, no tool cards**: the response is never partially displayed

### PWA

- `manifest.json` for add-to-home-screen
- Mobile viewport, touch-friendly controls
- No service worker: there is no offline shell, so with the host unreachable
  the phone shows the browser's own connection error

## Data Model

Two tables in Postgres on pg01:

- **conversations**: `id` (uuid), `title`, `session_id`, `status`
  (`idle | running | stopped | error`), `created_at`, `updated_at`
- **messages**: `id` (uuid), `conversation_id` (FK), `role`
  (`user | assistant`), `status` (`running | complete | stopped | error`),
  `content`, `created_at`

SDK session resumption is the `conversations.session_id` column: a UUID the
app picks when it creates the conversation. Every prompt in the conversation
runs in that session, passed as `sessionId` while the CLI has no transcript
for it and as `resume` once it has (docs/GLOSSARY.md, session).

`conversations.title` is the first 40 characters of the first prompt.

`conversations.updated_at` is when the last prompt was sent, not when its
answer landed: the terminal write leaves it alone. The sidebar sorts by it,
which is the right order for how the app is used, one topic at a time. Only
prompts overlapping across conversations would show the difference.

### Migrations

Drizzle ORM schema in `src/db/schema.ts`. SQL migrations live in `drizzle/`
and are generated with `make db-generate` (which runs `drizzle-kit generate`).
Migrations are applied at server startup via
`drizzle-orm/node-postgres/migrator` - no separate migration step in
deployment. Fail-on-startup is the right semantics for a single-instance
service: if migrations don't apply, refusing to serve traffic is correct.

### Why Postgres on a separate VM

- Storage isolation: dock01 has limited disk; pg01's data volume is sized
  for unbounded conversation growth
- Engine choice: SQLite worked at v1 scale but lacks proper concurrent
  writers, network access, and online backup tooling
- Lab pattern: pg01 is meant to back multiple lab services over time -
  this is the first

### Connection model

Single connection pool (`pg.Pool`) per app process. The pool is lazy - the
first query opens a TCP connection. On `SIGTERM`/`SIGINT` the server stops
accepting HTTP, aborts every running query and waits for its terminal write,
then drains the pool with `pool.end()`.

`pg_hba.conf` on pg01 was set up with a per-app rule:
`host pocket_claude pocket_claude_app 10.20.0.110/32 scram-sha-256` -
only dock01 can connect to this DB as this role. Adding new apps means
adding new rules, not relaxing existing ones.

## Auth

**HTTP layer:** none, by design. Anyone who can reach port 9800 can run
prompts with `bypassPermissions` on the mounted directories, and two networks
can reach it: the tailnet, where every device is Nick's own, and the lab
subnet (`10.20.0.0/24`), because Docker publishes the port on `0.0.0.0`. Both
are Nick's, and the lab-subnet reach is a known, accepted trade-off rather
than an oversight.

**Claude subscription:** a `claude setup-token` token, passed to the
container in `.env` as `CLAUDE_CODE_OAUTH_TOKEN`. The CLI subprocess
inherits the server's environment and authenticates with it; nothing in the
app reads or refreshes credentials. The token has no refresh token and is
replaced by hand when it ends.

The token is opaque, and the SDK reports no expiry for a token from the
environment, so its end date is configured beside it as
`CLAUDE_TOKEN_EXPIRES_AT`. `src/sdk/token_expiry.ts` reads it at startup
(a token without a date stops the server) and `GET /api/token-expiry`
reports where the token stands. The phone shows a banner from 30 days
before the date, and a red one after it.

Before 2026-11-29 the app refreshed a `claude auth login` grant in
`~/.claude/.credentials.json` itself (`src/sdk/auth.ts`, now deleted),
because the CLI never calls the SDK's `getOAuthToken` callback for the
TypeScript SDK entrypoint. It still did not in 0.3.332.

## SDK Integration

Each prompt is one `query()` call from `@anthropic-ai/claude-agent-sdk`,
wrapped in a `ManagedQuery` (`src/sdk/managed_query.ts`) that owns the
assistant message row from insert to terminal write. `process-manager.ts`
keeps a map of the active `ManagedQuery` per conversation so the stop
endpoint and the shutdown handler can find them.

### SDK configuration

- `model: claude-opus-5-5`, pinned in `managed_query.ts`. It needs Claude
  Code 2.1.280 or newer, so the SDK is pinned to 0.3.332, which ships 2.1.332
- `permissionMode: bypassPermissions`
- `abortController` passed to the SDK - stop, timeout and shutdown all abort through it
- `sessionId` or `resume` set to the conversation's session ID, by whether
  `getSessionInfo` finds a transcript for it in `DEFAULT_CWD`'s project folder
- `cwd` is `DEFAULT_CWD` for every conversation
- `settingSources: ["project"]` - project-level settings and CLAUDE.md load,
  user-level ones do not
- `systemPrompt`: the `claude_code` preset with `config/CLAUDE.md` appended

### Phone system prompt

The desktop behavior contract assumes a keyboard and a filesystem the reader
can open. `config/CLAUDE.md` is the phone version, generated by
`make sync-claude`:

1. copy `~/.claude/output-styles/personal.md`
2. strip its frontmatter
3. append `config/phone-additions.md` (mobile overrides)

The same target builds `config/reference-snapshot.md`: the desktop's global
reference `~/.claude/CLAUDE.md` under the header in
`config/reference-header.md`, which dates the copy and tells the agent not to
edit it. Both files are gitignored, and both sources exist only on the desktop,
so the target runs there. `make sync-phone` runs it, copies the prompt to the
deploy host's `config/` and the snapshot to the working directory as
`CLAUDE.md`, and restarts the container. The SDK's project settings load that
`CLAUDE.md` on every query; the prompt is read only at startup.

The output style names the passthrough service only as `$PASSTHROUGH_URL`,
so the prompt needs no rewriting. `docker-compose.yml` sets that variable to
`http://host.docker.internal:8191`, and the agent's shell inherits it.

`config/CLAUDE.md` is gitignored and is read once, at server startup. The
server will not start without it, and a re-sync needs a container restart to
take effect.

### Memory

The phone agent's Claude Code memory is the project memory of its working
directory, under `~/.claude/projects/` on the deploy host. It holds the
general chat memory and is the only copy: nothing mirrors it to the desktop,
and the desktop agents reach it over SSH. The desktop owns the other two
stores, the behavior contract and the global reference, and they flow one
way, desktop to phone, through `make sync-phone`. The agent sees them as
dated copies; `config/phone-additions.md` tells it to save new facts to its
own memory and to say when one belongs on the desktop.

## Scope

### Deferred

- Tool activity on the phone (built once, cut in the simplification)
- SSE replay for late subscribers
- Remote wake of the app host
- Cloud fallback when the host is offline
- Conversation search
- File/image attachments in prompts

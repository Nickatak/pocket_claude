# Pocket Claude

Mobile-first interface for Claude Code that pipes prompts from your phone into
the Claude Code SDK over Tailscale. Uses your existing Claude Max subscription
(no API costs) and your CLAUDE.md config, so your phone gets the same Claude
harness your terminal does.

**Status:** in daily use on the author's homelab, by one person. Tests cover
the database layer and the message lifecycle against a real Postgres, and the
phone UI end to end in Chromium; see [CONTRIBUTING.md](CONTRIBUTING.md#testing).

## What it does

- Spawns and manages Claude Code SDK agent sessions from a phone
- Durable execution: the server owns the agent from prompt to terminal.
  Disconnect mid-run, reconnect later, the result lands in the DB and the
  phone catches up via REST.
- Per-message FSM (finite-state machine: running → complete | stopped | error). The phone shows
  "Thinking..." and then the finished response: no partial-text rendering,
  no race-prone in-flight state. Tool activity is not shown.
- Conversation persistence with SDK session resumption across prompts
- Phone-tuned system prompt - `make sync-claude` pulls your Claude Code
  output style (`~/.claude/output-styles/personal.md`), appends mobile
  overrides from `config/phone-additions.md`, and the result rides every SDK call as
  `systemPrompt.append`. Your behavior contract carries over from desktop;
  fields whose value depends on you being at a keyboard get re-specified.
- Stop/abort running agents on demand

## Why not claude.ai?

Claude.ai has no persistent memory across conversations - just an abbreviated
profile of ~30 facts. Claude Code has a global `CLAUDE.md` and project-level
memory that loads into every prompt. That's vastly more configurable and
significantly more performant once your config is dialed in - and Pocket Claude
lets you keep using it from your phone without paying for API access.

## Architecture

Two-VM split:

- **app host** (`dock01`) - serves the PWA, runs the Claude Code SDK as child
  processes, talks to Postgres
- **DB host** (`pg01`) - Postgres 17, lab-subnet only

Phone connects to the app host directly over Tailscale. There is no auth: it is
a single-user app, and both networks that can reach it (the tailnet and the
lab subnet) are the author's own.

- Postgres (drizzle ORM, migrations applied at startup)
- SSE for the one server→client push (a message reaching its terminal
  state), REST for commands and reconnect catch-up
- Vanilla PWA frontend, no framework

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full picture, and
[docs/GLOSSARY.md](docs/GLOSSARY.md) for what words like "query", "message"
and "status" mean in this codebase.

## Prerequisites

- Linux host (any distribution; the author's `dock01` runs Debian 13)
- Docker + docker compose
- A Postgres 17 instance reachable from the app host. For development,
  `docker-compose.dev.yml` brings up a local one.
- Tailscale (or any VPN that gives your phone a route to the app host)
- Claude Max subscription. Run `claude setup-token` on any machine with a
  browser, and put the printed token in `.env` as `CLAUDE_CODE_OAUTH_TOKEN`
  with the date it expires as `CLAUDE_TOKEN_EXPIRES_AT`. The server refuses
  to start with a token and no date, and the phone shows a banner from 30
  days before that date. To replace the token, mint a new one, update both
  values and restart the container.

This is the author's setup. Paths are hardcoded to `/home/nick` and the lab
subnet `10.20.0.0/24` - swap them in `docker-compose.yml`, `.env`, and your
Postgres host's `pg_hba.conf`. The app itself only cares about `DATABASE_URL`.

## Usage

### The phone system prompt

The server reads `config/CLAUDE.md` once at startup and exits if the file is
missing. It is gitignored, so a fresh clone does not have it:

```bash
# Build config/CLAUDE.md from your output style + mobile overrides
# (re-run after editing ~/.claude/output-styles/personal.md or config/phone-additions.md,
#  then restart the server)
make sync-claude
```

`make sync-claude` needs `~/.claude/output-styles/personal.md` and
`~/.claude/CLAUDE.md` on the machine it runs on; it also builds
`config/reference-snapshot.md` from the second. If the deploy host does not
have those files, run `make sync-phone` on a machine that does: it builds
both, copies them to the deploy host (`DEPLOY_HOST`, `DEPLOY_DIR`,
`PHONE_WORKSPACE` in the Makefile) and restarts the container. See
"Phone system prompt" and "Memory" in `docs/ARCHITECTURE.md`.

### Local development

```bash
# One time: bring up a local Postgres (persists in a named volume)
make db-up

# Run the dev server with hot reload, pointed at the local dev DB
# (npm 11.12.1 or newer: package.json's devEngines refuses older ones)
npm install
set -a; . ./.env; set +a
make dev
```

Local `.env` needs `DATABASE_URL` pointed at the dev DB - see
`docker-compose.dev.yml` for the credentials and port. The dev script does not
load `.env` on its own, which is what the `set -a` line is for.

### Checks

```bash
npm run lint         # eslint (npm run lint:fix applies the spacing rules)
npm run typecheck    # tsc --noEmit, over src/ and tests/
npm test             # node:test, no database or network needed
make test-db         # database tests, against a throwaway Postgres 17 in Docker
make test-e2e        # the page in Chromium against the app, same throwaway Postgres
npm run build        # tsc to dist/
```

CI runs all six on every push to `main` and on pull requests, then builds the
Docker image, starts it against an empty Postgres, requests the API, and
checks that a restart marks a crashed prompt stopped.

### Database changes

When you edit `src/db/schema.ts`:

```bash
make db-generate    # generates a new SQL migration in drizzle/
```

Migrations apply automatically at server startup - no separate migrate step in
the deploy.

### Production deploy

Deploys are manual. The app host is on a private subnet that hosted CI runners
cannot reach, so nothing deploys on push. On the app host, in the checkout:

```bash
git pull
make docker-up       # build image, start container (hits the external DB via DATABASE_URL)
make docker-logs
make docker-rebuild  # force rebuild image and restart
```

`.env` on the deploy host carries the prod `DATABASE_URL` and the Claude token
and is loaded via
`env_file:` in `docker-compose.yml`, so secrets stay out of git.

Run `make help` for all commands.

## Standards

See [CONTRIBUTING.md](CONTRIBUTING.md).

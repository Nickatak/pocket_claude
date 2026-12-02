# Contributing Standards

## Philosophy

Pythonic sensibility in a TypeScript codebase. This code should be scannable,
boring, and obvious. If you have to re-read a line to understand it, rewrite it.

### Core principles

1. **Explicit over implicit** - no clever type inference tricks, no overloaded
   generics doing five things, no magic. If a type isn't obvious, annotate it.
2. **Readability over cleverness** - if a for loop is clearer than a chain of
   `.reduce().flatMap().filter()`, use the for loop.
3. **Name things for what they are** - a reader should know what a name means
   without looking it up. Short forms are fine when they are a common
   convention (`req`, `res`, `err`) or plainly shorten a word the code is
   about (`msg` for a message row, `conv` for a conversation, `mq` beside the
   `ManagedQuery` it holds). Invented initialisms are not: `iq`, `mgt`. No
   single-letter variables outside of trivial loops.
4. **Straightforward control flow** - minimize nesting, early-return over else
   chains, avoid callback hell. If async flow gets tangled, break it into named
   functions.

## Error handling

Explicit try/catch at every boundary where an error can occur. Uncaught exceptions
crashing the process is not acceptable. If middleware or a framework catches errors
at a higher level, that's fine - but don't rely on it silently. Be deliberate about
what throws and what's caught.

## Documentation

Every module gets a top-level docstring explaining **why it exists** and what role
it plays in the system. Not what it exports - why it's here.

A function gets a docstring when there is something its name and signature
don't say: why it exists, why it works this way, or what non-obvious thing it
handles. A function whose name says everything (`closeSidebar()`) goes
without one.

```typescript
/** The sidebar shows one line per conversation, so the title is the first prompt on one line, cut short. */
function deriveTitle(promptText: string): string {
```

Inline comments only when a specific line is non-obvious - but if you need a lot
of inline comments, the code is probably too clever. Simplify first, comment second.

Comments are plain, declarative statements: what this code is for, the
constraint that isn't obvious, and why it works this way. Leave out
history and contrast ("no relay", "v2", "the table is gone"), punchy
fragments ("No X, no Y", "and that's it"), and summaries of the whole
system in a file header. History belongs in `docs/` or in git. Don't
explain language mechanics (what a closure or `await` does) or restate
what the code plainly shows; write for a reader who knows TypeScript.

`docs/GLOSSARY.md` pins down the words this codebase uses in more than one
sense ("query", "message", "status", "result", "session"). A change that
adds such a term, renames one, or changes what one means updates the
glossary in the same commit. A new status value, a renamed function the
glossary names, or a new kind of SSE event all count. Use the glossary's
qualified names in code comments and docs where a bare word would be
ambiguous.

## Dependencies

Minimal. Every dependency must be justified - what does it give us that we can't
do in a reasonable amount of code ourselves? "It's popular" is not justification.
"It handles edge cases we'd get wrong" is.

## File organization

No rigid rules. If the architecture is right, files stay small naturally. If a
file is getting long, that's a design signal, not a formatting problem.

## Testing

Tests live in `tests/` and run with Node's built-in runner (`npm test`), except
the end-to-end tests below, which use Playwright. No mocking library.

Tests that need Postgres live in `tests/db/` and run with `make test-db`,
which starts a throwaway Postgres 17 in Docker, runs `npm run test:db`
against it and removes it. Each test file creates its own database through
`tests/db/test_database.ts` and drops it when done. They are pointed at a
server by `TEST_DATABASE_URL`, never `DATABASE_URL`, and refuse anything that
is not local, so a test run cannot touch a real database. The SQL and the
migrations are what these test, so there is no fake database.

End-to-end tests live in `tests/e2e/` and run with `make test-e2e`, the same
way on its own Postgres. Each test drives the real page in Chromium, at a
phone's viewport, against the app started in the test process with a fake
SDK (`tests/e2e/fixtures.ts`). The app listens on the machine's non-loopback
address, never `localhost`: the phone loads the page over plain HTTP from a
Tailscale address, which is not a secure context, and `localhost` is one, so
a test there would miss anything that only breaks on the phone. `openApp()`
asserts the page is outside a secure context. Chromium is installed once per
machine with `npx playwright install chromium`.

- Every test asserts a behavior a user of the module depends on. A test that
  cannot fail when the code is wrong is worse than no test.
- Hand-written fakes instead of mocks, and no network: the listener in
  `tests/emitter.test.ts` is a small function that records what it was
  given, not a patched library. Pass time and the environment in rather than
  reading the real ones, as `tests/token_expiry.test.ts` does.
- Production code is not bent to make a test pass. If something cannot be
  tested as written, that is a design finding to raise, not to work around.
- `npm run typecheck` covers `tests/` too, so a test that imports something
  that no longer exists fails the check instead of rotting quietly.

Covered today: the SSE emitter, the token-expiry check, how a result event
becomes a reply or an error, and reply rendering (`tests/markdown.test.ts`
runs `public/markdown.js` in jsdom with the real marked and DOMPurify), the
migrations, the repository and the message lifecycle (`ManagedQuery` with a
fake SDK; all three in `tests/db/`), and the frontend (`tests/e2e/`). The
process manager and the HTTP routes run under the end-to-end tests but have no
tests of their own, and startup and shutdown have none beyond CI's image job
(boot against an empty database, and a restart after a crash).
`scratch/TEST_PLAN.md` (untracked) lists what is left.

A test that waits on something asynchronous to end (an abort, a timeout)
sets its own `timeout`, shorter than anything in the code that could end it
another way. Then passing proves the intended path ended it, and a broken
path fails the test instead of hanging the run.

Code that needs the outside world is handed it rather than importing it, so a
test can hand it a fake. `ManagedQuery` and the process manager get the SDK's
`query` function, the transcript lookup, the system prompt and the timeout from
`createProcessManager()`; the routes get the process manager from `buildApp()`
in `src/app.ts`; shutdown gets what it closes from `createShutdown()`. Only
`src/server.ts` wires the real pieces, and importing it starts the server, so
tests never import it.

## Style

- Explicit type annotations where they aid readability (function signatures,
  non-obvious returns). Don't annotate what TypeScript can trivially infer
  (`const x: number = 5` is noise).
- `const` by default, `let` only when mutation is needed.
- No `any` unless absolutely unavoidable, and if so, comment why.
- Prefer `interface` over `type` for object shapes (consistency, not dogma).
- No default exports - named exports only.
- Code is laid out in paragraphs: a blank line between logical steps, never
  two, no line-length limit. `npm run lint` enforces the cases a tool can
  decide (`eslint.config.mjs`); `npm run lint:fix` applies them.
- The same goes for the fields of an object literal: group them by purpose
  and put a blank line between groups, as `src/db/schema.ts` does with its
  columns. No lint rule covers this, so place them by hand.

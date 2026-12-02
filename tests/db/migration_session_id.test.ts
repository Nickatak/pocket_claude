/**
 * Tests for drizzle/0003_session_id_not_null.sql against data written
 * before it.
 *
 * Production holds conversations whose first prompt never produced a
 * result event, so their session_id is null. The migration has to give
 * each of them an ID before making the column NOT NULL, or it fails on
 * startup; and it must not touch an ID a conversation already has, or
 * that conversation loses its Claude Code session.
 *
 * Its own file because it needs a database migrated only up to 0002.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, getDb, runMigrations } from "../../src/db/index";
import { createTestDatabase, type TestDatabase } from "./test_database";

const MIGRATIONS = path.join(__dirname, "..", "..", "drizzle");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let database: TestDatabase;
let folderBefore0003: string;

before(async () => {
  database = await createTestDatabase();

  // The migrations folder as it was before 0003: the same SQL files, with
  // the journal cut off after 0002.
  folderBefore0003 = mkdtempSync(path.join(tmpdir(), "pocket-claude-migrations-"));
  cpSync(MIGRATIONS, folderBefore0003, { recursive: true });

  const journalPath = path.join(folderBefore0003, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));

  journal.entries = journal.entries.filter((entry: { tag: string }) => entry.tag < "0003");
  writeFileSync(journalPath, JSON.stringify(journal));
});

after(async () => {
  await closeDb();
  await database.drop();
  rmSync(folderBefore0003, { recursive: true, force: true });
});

async function sessionIds(): Promise<Record<string, string | null>> {
  const result = await getDb().execute(sql`SELECT title, session_id FROM conversations ORDER BY title`);

  return Object.fromEntries(result.rows.map((row) => [row.title as string, row.session_id as string | null]));
}

describe("migration 0003 (session_id NOT NULL)", () => {
  it("gives every conversation without a session ID its own new one, keeps existing IDs, and then refuses nulls", async () => {
    await migrate(getDb(), { migrationsFolder: folderBefore0003 });

    await getDb().execute(sql`
      INSERT INTO conversations (id, title, status, session_id) VALUES
        ('00000000-0000-4000-8000-000000000001', 'has a session', 'idle', 'existing-session-id'),
        ('00000000-0000-4000-8000-000000000002', 'stopped first prompt', 'stopped', NULL),
        ('00000000-0000-4000-8000-000000000003', 'failed first prompt', 'error', NULL)
    `);

    await runMigrations();

    const ids = await sessionIds();

    assert.equal(ids["has a session"], "existing-session-id");
    assert.match(ids["stopped first prompt"] ?? "", UUID);
    assert.match(ids["failed first prompt"] ?? "", UUID);
    assert.notEqual(ids["stopped first prompt"], ids["failed first prompt"]);

    await assert.rejects(
      getDb().execute(sql`
        INSERT INTO conversations (id, title, status) VALUES ('00000000-0000-4000-8000-000000000004', 'no session', 'idle')
      `),

      // Postgres's not_null_violation, on the wrapped error Drizzle rethrows.
      (error: Error & { cause?: { code?: string; column?: string } }) =>
        error.cause?.code === "23502" && error.cause?.column === "session_id",
    );
  });
});

/**
 * Tests for runMigrations() in src/db/index.ts.
 *
 * The server migrates at every startup, against a database that already
 * holds every conversation. A migration set that fails on an empty
 * database breaks a fresh install; one that is not a no-op the second
 * time breaks every restart, or worse, rewrites data.
 *
 * Its own file because it needs a database nothing has migrated yet.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { closeDb, getDb, runMigrations } from "../../src/db/index";
import { createTestDatabase, type TestDatabase } from "./test_database";

let database: TestDatabase;

before(async () => {
  database = await createTestDatabase();
});

after(async () => {
  await closeDb();
  await database.drop();
});

async function columnsOf(table: string): Promise<string[]> {
  const result = await getDb().execute(sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table}
    ORDER BY column_name
  `);

  return result.rows.map((row) => row.column_name as string);
}

async function publicTables(): Promise<string[]> {
  const result = await getDb().execute(sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' ORDER BY table_name
  `);

  return result.rows.map((row) => row.table_name as string);
}

async function appliedMigrationCount(): Promise<number> {
  const result = await getDb().execute(sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`);

  return result.rows[0].count as number;
}

describe("runMigrations", () => {
  it("builds the schema on an empty database, and a second run changes nothing", async () => {
    await runMigrations();

    // tool_events was created by 0000 and dropped by 0002.
    assert.deepEqual(await publicTables(), ["conversations", "messages"]);
    assert.deepEqual(await columnsOf("conversations"), ["created_at", "cwd", "id", "session_id", "status", "title", "updated_at"]);
    assert.deepEqual(await columnsOf("messages"), ["content", "conversation_id", "created_at", "id", "role", "status"]);

    const migrationsAfterFirstRun = await appliedMigrationCount();

    assert.equal(migrationsAfterFirstRun, 4);

    // A row written between the two runs must survive the second one.
    await getDb().execute(sql`
      INSERT INTO conversations (id, title, status, session_id)
      VALUES ('00000000-0000-4000-8000-000000000001', 'kept', 'idle', 'a-session')
    `);

    await runMigrations();

    assert.equal(await appliedMigrationCount(), migrationsAfterFirstRun);

    const kept = await getDb().execute(sql`SELECT title FROM conversations`);

    assert.deepEqual(kept.rows, [{ title: "kept" }]);
  });
});

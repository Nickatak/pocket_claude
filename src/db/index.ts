/**
 * Postgres connection pool and drizzle handle.
 *
 * Migrations run from ./drizzle at startup. The pool itself is lazy -
 * the first query opens a connection. The shutdown handler in server.ts
 * calls closeDb() to drain it.
 */

import { Pool } from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import path from "path";
import * as schema from "./schema";

let pool: Pool;
let db: NodePgDatabase<typeof schema>;

function buildPool(): Pool {
  const url = process.env.DATABASE_URL;

  if (!url) {
    throw new Error("DATABASE_URL is required");
  }

  return new Pool({ connectionString: url });
}

/**
 * The one Drizzle handle, built on first use rather than at import, so
 * importing a module that uses the database does not need DATABASE_URL.
 */
export function getDb(): NodePgDatabase<typeof schema> {
  if (!db) {
    pool = buildPool();
    db = drizzle(pool, { schema });
  }

  return db;
}

/** Run pending migrations. Call once at startup before serving traffic. */
export async function runMigrations(): Promise<void> {
  const handle = getDb();

  await migrate(handle, {
    migrationsFolder: path.join(__dirname, "..", "..", "drizzle"),
  });
}

/**
 * Drain the connection pool. Call during shutdown after no more queries
 * will be issued. Safe to call before getDb() ever ran (no-op).
 */
export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
  }
}

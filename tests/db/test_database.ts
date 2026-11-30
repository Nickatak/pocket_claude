/**
 * A throwaway Postgres database for one test file.
 *
 * The database tests need a real Postgres: what they check is the SQL and
 * the migrations, which a fake would not run. Each test file gets a
 * database of its own, created here and dropped when the file is done, so
 * files never see each other's rows. Node's test runner runs each file in
 * its own process, which is why one database per file is enough.
 *
 * The server's own database comes from DATABASE_URL. Tests are pointed at
 * a server through TEST_DATABASE_URL instead, and only a local one: a test
 * run can never create or drop databases on pg01 by mistake.
 */

import { randomBytes } from "crypto";
import { Client } from "pg";

export interface TestDatabase {
  /** Drops the database. Close the app's pool (closeDb) first. */
  drop(): Promise<void>;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function adminUrl(): URL {
  const raw = process.env.TEST_DATABASE_URL;

  if (!raw) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Run `make test-db`, which starts a throwaway Postgres and sets it.",
    );
  }

  const url = new URL(raw);

  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(`TEST_DATABASE_URL must point at a local Postgres, not ${url.hostname}`);
  }

  return url;
}

/**
 * Creates an empty database and points DATABASE_URL at it, so the app's
 * own pool (src/db/index.ts, which reads DATABASE_URL on first use)
 * connects there. Call it before anything touches the database.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const admin = adminUrl();
  const name = `pocket_claude_test_${process.pid}_${randomBytes(4).toString("hex")}`;
  const client = new Client({ connectionString: admin.toString() });

  await client.connect();

  try {
    await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }

  const testUrl = new URL(admin.toString());

  testUrl.pathname = `/${name}`;
  process.env.DATABASE_URL = testUrl.toString();

  return {
    async drop(): Promise<void> {
      const dropper = new Client({ connectionString: admin.toString() });

      await dropper.connect();

      try {
        await dropper.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await dropper.end();
      }
    },
  };
}

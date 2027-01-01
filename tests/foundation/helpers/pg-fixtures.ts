// Ephemeral PostgreSQL 18 databases for the VER-001 integration suites (not a test file).
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import { assertTestDatabaseUrl } from "../../../scripts/test-database-url.mjs";

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL must point at the disposable postgres_test server");
  return assertTestDatabaseUrl(url, "TEST_DATABASE_URL");
}

export function urlForDatabase(name: string): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

function adminClient(): pg.Client {
  return new pg.Client({ connectionString: urlForDatabase("postgres"), connectionTimeoutMillis: 5_000 });
}

export async function admin(statement: string): Promise<void> {
  const client = adminClient();
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

export interface EphemeralDb {
  name: string;
  url: string;
  drop(): Promise<void>;
}

function ephemeralDb(name: string): EphemeralDb {
  return { name, url: urlForDatabase(name), drop: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
}

export async function createEphemeralDb(prefix: string): Promise<EphemeralDb> {
  const name = assertDatabaseName(`${prefix}_${randomBytes(6).toString("hex")}`);
  await admin(`CREATE DATABASE ${name}`);
  return ephemeralDb(name);
}

export function assertDatabaseName(name: string): string {
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`unsafe database name: ${JSON.stringify(name)}`);
  return name;
}

/**
 * An ephemeral database with the canonical schema: a clone of the run's migrated template
 * (integration-global-setup.ts), or migrated from scratch when there is no template.
 */
export async function createMigratedDb(prefix: string): Promise<EphemeralDb> {
  assertDatabaseName(prefix);
  const template = process.env.TEST_DB_TEMPLATE_NAME;
  if (!template) {
    const db = await createEphemeralDb(prefix);
    try {
      await provisionCanonicalSchema(db.url);
    } catch (error) {
      await db.drop().catch((cleanup) => console.error("cleanup drop failed", cleanup));
      throw error;
    }
    return db;
  }

  return cloneDatabase(template, `${prefix}_${randomBytes(6).toString("hex")}`);
}

/** A new database `name` copied from `template`, which must have no open connections. */
export async function cloneDatabase(template: string, name: string): Promise<EphemeralDb> {
  assertDatabaseName(template);
  assertDatabaseName(name);
  const client = adminClient();
  await client.connect();
  try {
    // Parallel workers clone one at a time; concurrent clones of one source can fail with 55006.
    // Ending this dedicated session releases the lock.
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [template]);
    await client.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
  } finally {
    await client.end();
  }
  return ephemeralDb(name);
}

export async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** The canonical schema is exactly what the migrations create. */
export async function provisionCanonicalSchema(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
  } finally {
    await pool.end();
  }
}

export const RESTORABLE_TABLES = [
  "user_profiles",
  "canonical_ingredients",
  "stocked_bottles",
  "cocktails",
  "recipe_items",
  "cocktail_photos",
  "reviews",
  "review_hides",
  "promotion_mode_settings",
  "promotion_cocktail_overrides",
  "catalog_feature_settings",
] as const;

export const EXCLUDED_TABLES = [
  "guest_access_policy",
  "user_sessions",
  "display_pairing_codes",
  "promotion_display_sessions",
  "api_tokens",
  "rate_limit_buckets",
  "idempotency_keys",
  "media_deletion_outbox",
  "printed_guest_codes",
] as const;

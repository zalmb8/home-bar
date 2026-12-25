// Ephemeral PostgreSQL 16 databases for the VER-001 integration suites (not a test file).
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL must point at the disposable postgres_test server");
  return url;
}

export function urlForDatabase(name: string): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

async function admin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: urlForDatabase("postgres") });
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

export async function createEphemeralDb(prefix: string): Promise<EphemeralDb> {
  const name = `${prefix}_${randomBytes(6).toString("hex")}`;
  await admin(`CREATE DATABASE ${name}`);
  return { name, url: urlForDatabase(name), drop: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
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
] as const;

// VER-006 T1-T3 (STR-030): the real migrations on a fresh PostgreSQL 16 database, with no fixture DDL.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import {
  ensurePromotionModeSettings,
  getExcludedCocktailIds,
  getPromotionExportProjection,
  isCocktailExcludedFromPromotion,
} from "@/modules/promotion/projections";
import { createEphemeralDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const { cocktails, promotionCocktailOverrides, promotionModeSettings } = schema;

const exec = promisify(execFile);
const UTC_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const DEFAULTS = { slideDurationSeconds: 15, rotateCommentsWithinSlide: true, commentRotationSeconds: 5 };

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;

async function violation(work: PromiseLike<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await work;
  } catch (error) {
    const { code, constraint } = ((error as { cause?: unknown }).cause ?? error) as pg.DatabaseError;
    return { code, constraint };
  }
  throw new Error("expected the statement to fail");
}

const checkViolation = (constraint: string) => ({ code: "23514", constraint });

async function cocktail(id: string = randomUUID()): Promise<string> {
  await db.insert(cocktails).values({ id, name: `cocktail-${id}`, preparationSteps: ["Stir"] });
  return id;
}

// Raw SQL, so values the TypeScript types forbid still reach the database.
const insertOverride = (cocktailId: string, type: string, pinOrder: number | null) =>
  pool.query(
    "INSERT INTO promotion_cocktail_overrides (cocktail_id, override_type, pin_order) VALUES ($1, $2, $3)",
    [cocktailId, type, pinOrder],
  );

const readOnly = <T>(work: Parameters<typeof db.transaction<T>>[0]) =>
  db.transaction(work, { isolationLevel: "repeatable read", accessMode: "read only" });

const settingsRows = async () => (await pool.query("SELECT * FROM promotion_mode_settings")).rows;

beforeAll(async () => {
  database = await createEphemeralDb("ver006_promotion");
  pool = new pg.Pool({ connectionString: database.url, max: 4 });
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 60_000);

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    await database?.drop();
  }
});

beforeEach(async () => {
  await db.delete(cocktails);
  await db.delete(promotionModeSettings);
  await ensurePromotionModeSettings(db);
});

describe("T1: settings singleton", () => {
  it("is seeded with the defaults by the migration alone", async () => {
    const fresh = await createEphemeralDb("ver006_seed");
    const freshPool = new pg.Pool({ connectionString: fresh.url, max: 1 });
    try {
      await migrate(drizzle(freshPool), { migrationsFolder: "./drizzle" });
      const { rows } = await freshPool.query("SELECT * FROM promotion_mode_settings");
      expect(rows).toEqual([
        {
          id: 1,
          slide_duration_seconds: 15,
          rotate_comments_within_slide: true,
          comment_rotation_seconds: 5,
          updated_at: expect.any(Date),
        },
      ]);
    } finally {
      await freshPool.end();
      await fresh.drop();
    }
  });

  it("re-seeds and re-ensures without touching household settings", async () => {
    await db.update(promotionModeSettings).set({ slideDurationSeconds: 42, rotateCommentsWithinSlide: false });
    const before = await settingsRows();

    const migration = await readFile("drizzle/0004_promotion_mode_schema.sql", "utf8");
    const seed = migration.split("--> statement-breakpoint").find((part) => part.includes("INSERT INTO"));
    expect((await pool.query(seed!)).rowCount).toBe(0);
    const rows = await Promise.all(Array.from({ length: 4 }, () => ensurePromotionModeSettings(db)));

    for (const row of rows) expect(row).toMatchObject({ id: 1, slideDurationSeconds: 42 });
    expect(await settingsRows()).toEqual(before);
  });

  it("creates the row when concurrent callers find it absent", async () => {
    await db.delete(promotionModeSettings);
    const rows = await Promise.all(Array.from({ length: 4 }, () => ensurePromotionModeSettings(db)));
    for (const row of rows) expect(row).toMatchObject({ id: 1, ...DEFAULTS });
    expect(await settingsRows()).toHaveLength(1);
  });

  it.each([
    ["id", 2, "chk_promotion_mode_settings_singleton"],
    ["slide_duration_seconds", 4, "chk_promotion_mode_settings_slide_duration"],
    ["slide_duration_seconds", 61, "chk_promotion_mode_settings_slide_duration"],
    ["comment_rotation_seconds", 2, "chk_promotion_mode_settings_comment_rotation"],
    ["comment_rotation_seconds", 21, "chk_promotion_mode_settings_comment_rotation"],
  ])("rejects an insert with %s = %i", async (column, value, constraint) => {
    await db.delete(promotionModeSettings);
    const insert = pool.query(`INSERT INTO promotion_mode_settings (${column}) VALUES ($1)`, [value]);
    expect(await violation(insert)).toEqual(checkViolation(constraint));
  });

  it.each([
    [5, 3],
    [60, 20],
  ])("accepts the bounds %i and %i", async (slideDurationSeconds, commentRotationSeconds) => {
    await db.update(promotionModeSettings).set({ slideDurationSeconds, commentRotationSeconds });
    expect(await settingsRows()).toHaveLength(1);
  });
});

describe("T2: cocktail overrides", () => {
  it("allows one override per cocktail", async () => {
    const id = await cocktail();
    await insertOverride(id, "pinned", 0);
    const duplicate = { code: "23505", constraint: "promotion_cocktail_overrides_pkey" };
    expect(await violation(insertOverride(id, "pinned", 0))).toEqual(duplicate);
    expect(await violation(insertOverride(id, "excluded", null))).toEqual(duplicate);
  });

  it.each([
    ["pinned", null, "chk_promotion_cocktail_overrides_pin_order"],
    ["pinned", -1, "chk_promotion_cocktail_overrides_pin_order"],
    ["excluded", 0, "chk_promotion_cocktail_overrides_pin_order"],
    // 'hidden' breaks both CHECKs, and PostgreSQL reports the first by name.
    ["hidden", null, "chk_promotion_cocktail_overrides_pin_order"],
  ])("rejects (%s, %s)", async (type, pinOrder, constraint) => {
    const id = await cocktail();
    expect(await violation(insertOverride(id, type, pinOrder))).toEqual(checkViolation(constraint));
  });

  it("removes the override when its cocktail is deleted", async () => {
    const pinned = await cocktail();
    const excluded = await cocktail();
    await insertOverride(pinned, "pinned", 0);
    await insertOverride(excluded, "excluded", null);
    await db.delete(cocktails).where(eq(cocktails.id, pinned));
    await db.delete(cocktails).where(eq(cocktails.id, excluded));
    expect(await db.select().from(promotionCocktailOverrides)).toEqual([]);
  });

  it("has the ordering index", async () => {
    const { rows } = await pool.query("SELECT indexdef FROM pg_indexes WHERE indexname = $1", [
      "idx_promotion_overrides_type_order",
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toContain("(override_type, pin_order, cocktail_id)");
  });
});

describe("T3: CTR-006 projections", () => {
  // Ids are chosen so that pin order, and not id order, decides between C2 and C3.
  const c1 = "00000000-0000-7000-8000-000000000009";
  const c2 = "00000000-0000-7000-8000-000000000002";
  const c3 = "00000000-0000-7000-8000-000000000003";
  const c4 = "00000000-0000-7000-8000-000000000004";

  async function seed(): Promise<void> {
    for (const id of [c1, c2, c3, c4]) await cocktail(id);
    const updatedAt = new Date("2026-12-18T21:14:30.987Z");
    await db.insert(promotionCocktailOverrides).values([
      { cocktailId: c2, overrideType: "pinned", pinOrder: 1, updatedAt },
      { cocktailId: c1, overrideType: "excluded", updatedAt },
      { cocktailId: c3, overrideType: "pinned", pinOrder: 0, updatedAt },
    ]);
    await db.update(promotionModeSettings).set({ updatedAt });
  }

  const override = (cocktailId: string, overrideType: string, pinOrder: number | null) => ({
    cocktailId,
    overrideType,
    pinOrder,
    updatedAt: "2026-12-18T21:14:30Z",
  });

  it("reports only excluded cocktails as excluded", async () => {
    await seed();
    await readOnly(async (tx) => {
      expect(await isCocktailExcludedFromPromotion(c1, tx)).toBe(true);
      for (const id of [c2, c3, c4, randomUUID(), "not-a-uuid"]) {
        expect(await isCocktailExcludedFromPromotion(id, tx), id).toBe(false);
      }
      expect(await getExcludedCocktailIds(tx)).toEqual(new Set([c1]));
    });
  });

  it("exports the exact CTR-006 shape in order inside a READ ONLY transaction", async () => {
    await seed();
    const projection = await readOnly((tx) => getPromotionExportProjection(tx));
    expect(projection).toStrictEqual({
      promotionModeSettings: { ...DEFAULTS, updatedAt: "2026-12-18T21:14:30Z" },
      promotionCocktailOverrides: [
        override(c1, "excluded", null),
        override(c3, "pinned", 0),
        override(c2, "pinned", 1),
      ],
    });
  });

  it("orders equal pin orders and excluded rows by cocktail id", async () => {
    for (const id of [c1, c2, c3, c4]) await cocktail(id);
    await insertOverride(c4, "pinned", 0);
    await insertOverride(c3, "pinned", 0);
    await insertOverride(c1, "excluded", null);
    await insertOverride(c2, "excluded", null);
    const { promotionCocktailOverrides: rows } = await getPromotionExportProjection(db);
    expect(rows.map((row) => row.cocktailId)).toEqual([c2, c1, c3, c4]);
    for (const row of rows) expect(row.updatedAt).toMatch(UTC_Z);
  });

  it("returns empty results with no overrides", async () => {
    expect((await getExcludedCocktailIds(db)).size).toBe(0);
    expect((await getPromotionExportProjection(db)).promotionCocktailOverrides).toEqual([]);
  });

  it("falls back to the defaults without writing when the singleton is absent", async () => {
    await db.delete(promotionModeSettings);
    const projection = await readOnly((tx) => getPromotionExportProjection(tx));
    expect(projection).toStrictEqual({
      promotionModeSettings: { ...DEFAULTS, updatedAt: "1970-01-01T00:00:00Z" },
      promotionCocktailOverrides: [],
    });
    expect(await settingsRows()).toEqual([]);
  });

  it("would fail with 25006 if a projection wrote inside that transaction", async () => {
    const write = readOnly((tx) => ensurePromotionModeSettings(tx));
    expect((await violation(write)).code).toBe("25006");
  });

  it("propagates database errors", async () => {
    const closed = new pg.Pool({ connectionString: database.url, max: 1 });
    await closed.end();
    const broken = drizzle(closed, { schema });
    await expect(isCocktailExcludedFromPromotion(c1, broken)).rejects.toThrow();
    await expect(getExcludedCocktailIds(broken)).rejects.toThrow();
    await expect(getPromotionExportProjection(broken)).rejects.toThrow();
  });
});

describe("RES-N4: raw backup of a purely migrated database", () => {
  it("succeeds with --skip-media and archives both promotion tables", async () => {
    const id = await cocktail();
    await insertOverride(id, "pinned", 0);
    const work = await mkdtemp(path.join(tmpdir(), "ver006-backup-"));
    try {
      const output = path.join(work, "out");
      await exec("bash", ["scripts/backup-raw.sh", "--skip-media", "--output-dir", output], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: database.url } as unknown as NodeJS.ProcessEnv,
        timeout: 60_000,
      });
      const archives = await readdir(output);
      expect(archives).toHaveLength(1);
      await exec("tar", ["-xzf", path.join(output, archives[0]!), "-C", work]);
      const sql = await readFile(path.join(work, "sql", "02-domain-tables.sql"), "utf8");
      expect(sql).toMatch(/^COPY public\.promotion_mode_settings \([^)]*\) FROM stdin;\n1\t15\t/m);
      expect(sql).toMatch(new RegExp(`^COPY public\\.promotion_cocktail_overrides \\([^)]*\\) FROM stdin;\\n${id}\\t`, "m"));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }, 90_000);
});

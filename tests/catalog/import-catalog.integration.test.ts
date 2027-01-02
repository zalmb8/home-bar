// #350: the real importer CLI against the built standalone server, a migrated PostgreSQL database
// and a temporary media directory. Needs `npm run build` first. The tests run in order and share
// one server: dry run, import, re-run, incremental update, then refused credentials.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type {
  ApiBottleListItem,
  ApiCocktailCard,
  ApiCocktailDetail,
  ApiIngredient,
  ApiPage,
} from "../../scripts/catalog-import/api-client";
import { generateApiToken } from "../../src/modules/access/crypto";
import { createMigratedDb, withClient, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const serverPath = path.resolve(".next/standalone/server.js");
const PINNED_BOTTLE = "Example Gin One";
const HIGHBALL = "Synthetic Highball";
const SODA = "Synthetic Syrup Soda";

let database: EphemeralDb | undefined;
let server: ChildProcess | undefined;
let origin = "";
let mediaDir = "";
let importDir = "";
let serverOutput = "";
const tokens = { write: "", secondWrite: "", read: "", revoked: "" };

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function seedTokens(url: string): Promise<void> {
  await withClient(url, async (client) => {
    const userId = uuidv7();
    await client.query(
      "INSERT INTO user_profiles (id, google_sub, display_name, verified_email) VALUES ($1, $2, 'Casey Host', 'host@example.test')",
      [userId, `test-${userId}`],
    );
    // A second write token gives the update run its own rate-limit bucket, so nothing waits on a refill.
    const scopes = { write: "write", secondWrite: "write", read: "read", revoked: "write" } as const;
    for (const [name, scope] of Object.entries(scopes) as [keyof typeof tokens, string][]) {
      const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
      tokens[name] = rawToken;
      await client.query(
        `INSERT INTO api_tokens (id, token_prefix, token_hash, label, scope, deployment_gen, created_by_user_id,
           created_by_display_name, expires_at, revoked_at, revoked_reason)
         VALUES ($1, $2, $3, $4, $5, '1', $6, 'Casey Host', NOW() + INTERVAL '1 day', $7, $8)`,
        [
          uuidv7(),
          tokenPrefix,
          tokenHash,
          name,
          scope,
          userId,
          name === "revoked" ? new Date() : null,
          name === "revoked" ? "individual" : null,
        ],
      );
    }
  });
}

/** The first run's catalog. `updated` changes stock, a note, a step, the Hero, the order and an altText. */
function manifest(updated = false) {
  return {
    version: 1,
    ingredients: [
      {
        name: "Synthetic Gin",
        category: "spirit",
        bottles: [
          { brandName: PINNED_BOTTLE, inStock: !updated, note: "Synthetic bottle" },
          { brandName: "Example Gin Two" },
        ],
      },
      { name: "Synthetic Syrup", category: "syrup", inStock: true },
      { name: "Synthetic Mint", category: "garnish", inStock: true },
    ],
    cocktails: [
      {
        name: HIGHBALL,
        description: "A placeholder drink.",
        preparationSteps: ["Fill a glass with ice.", updated ? "Stir twice." : "Stir once."],
        preparationNotes: updated ? "Serve very cold." : "Serve cold.",
        recipeItems: [
          { ingredient: "Synthetic Gin", pinnedBottle: PINNED_BOTTLE, quantity: 2, unit: "oz" },
          { ingredient: "Synthetic Syrup", quantity: 0.5, unit: "oz", isRequired: false },
          { ingredient: "Synthetic Mint", unit: "garnish" },
        ],
        photos: [
          {
            file: "one.png",
            isHero: !updated,
            displayOrder: updated ? 1 : 0,
            altText: updated ? "Placeholder red square, edited" : "Placeholder red square",
          },
          { file: "two.jpg", isHero: updated, displayOrder: updated ? 0 : 1, altText: "Placeholder blue square" },
        ],
      },
      {
        name: SODA,
        preparationSteps: ["Pour over ice."],
        recipeItems: [{ ingredient: "Synthetic Syrup", quantity: 1, unit: "oz" }],
      },
    ],
  };
}

// The CLI's current source, bundled once so that each run skips tsx's startup cost.
let bundlePath = "";
const manifestPath = () => path.join(importDir, "catalog.json");
const statePath = () => path.join(importDir, ".import-state.json");
const writeManifest = (value: unknown) => writeFile(manifestPath(), JSON.stringify(value));

/** Runs the CLI as an operator would, and checks that neither stream names the token or the origin. */
async function runCli(token: string, ...flags: string[]) {
  return runScript([bundlePath], token, ...flags);
}

async function runScript(script: string[], token: string, ...flags: string[]) {
  const child = spawn(
    process.execPath,
    [...script, "--file", manifestPath(), ...flags],
    {
      env: { PATH: process.env.PATH, HOME_BAR_ORIGIN: origin, HOME_BAR_API_TOKEN: token } as unknown as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 25_000,
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve, reject) => child.once("error", reject).once("close", resolve));
  for (const stream of [stdout, stderr]) {
    expect(stream).not.toContain(token);
    expect(stream).not.toContain("hb_tok_");
    expect(stream).not.toContain(new URL(origin).host);
  }
  return { code, stdout, stderr };
}

async function api<T>(route: string): Promise<T> {
  const response = await fetch(`${origin}${route}`, { headers: { Authorization: `Bearer ${tokens.read}` } });
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

async function rowCounts() {
  return withClient(database!.url, async (client) => {
    const { rows } = await client.query<Record<string, number>>(
      `SELECT (SELECT count(*) FROM canonical_ingredients)::int AS ingredients,
              (SELECT count(*) FROM stocked_bottles)::int AS bottles,
              (SELECT count(*) FROM cocktails)::int AS cocktails,
              (SELECT count(*) FROM recipe_items)::int AS "recipeItems",
              (SELECT count(*) FROM cocktail_photos)::int AS photos`,
    );
    return rows[0]!;
  });
}

const IMPORTED = { ingredients: 3, bottles: 2, cocktails: 2, recipeItems: 4, photos: 2 };

/** The catalog as the live read endpoints report it. */
async function catalog() {
  const ingredients = await api<ApiPage<ApiIngredient>>("/api/v1/ingredients?includeBottles=true");
  const bottles = await api<ApiPage<ApiBottleListItem>>("/api/v1/bottles");
  const cards = await api<ApiPage<ApiCocktailCard>>("/api/v1/cocktails?makeableOnly=false");
  const highball = cards.items.find((card) => card.name === HIGHBALL)!;
  const detail = await api<ApiCocktailDetail>(`/api/v1/cocktails/${highball.id}`);
  return { ingredients, bottles, cards, highball, detail };
}

beforeAll(async () => {
  if (!existsSync(serverPath)) throw new Error("Run `npm run build` before this test.");
  mediaDir = await mkdtemp(path.join(tmpdir(), "homebar-imp-media-"));
  importDir = await mkdtemp(path.join(tmpdir(), "homebar-imp-catalog-"));
  for (const [file, background] of [["one.png", "#b02020"], ["two.jpg", "#2040b0"]] as const) {
    await sharp({ create: { width: 64, height: 48, channels: 3, background } }).toFile(path.join(importDir, file));
  }
  bundlePath = path.join(importDir, "import-catalog.mjs");
  await build({
    entryPoints: ["scripts/import-catalog.ts"],
    bundle: true,
    platform: "node",
    target: "node26",
    format: "esm",
    outfile: bundlePath,
  });
  database = await createMigratedDb("homebar_imp_cli");
  await seedTokens(database.url);

  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      NODE_ENV: "production",
      APP_ENV: "test",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      APP_ORIGIN: origin,
      DATABASE_URL: database.url,
      APP_SIGNING_SECRET: "0123456789abcdef".repeat(4),
      COHOST_ALLOWLIST: "host@example.test",
      API_TOKEN_GENERATION: "1",
      GOOGLE_CLIENT_ID: "test-client",
      GOOGLE_CLIENT_SECRET: "test-secret",
      TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
      MEDIA_STORE_MODE: "local",
      LOCAL_MEDIA_DIR: mediaDir,
      // The host's prebuilt sharp cannot decode HEIC.
      SKIP_STARTUP_CHECKS: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout!.on("data", (chunk) => (serverOutput += chunk));
  server.stderr!.on("data", (chunk) => (serverOutput += chunk));
  await vi.waitFor(
    () => {
      if (server!.exitCode !== null || server!.signalCode !== null) throw new Error(`server exited: ${serverOutput}`);
      if (!serverOutput.includes("Ready in")) throw new Error(`server is not ready: ${serverOutput}`);
    },
    { timeout: 30_000, interval: 200 },
  );
}, 60_000);

afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server!.once("exit", resolve));
    server.kill("SIGKILL");
    await exited;
  }
  await database?.drop();
  for (const dir of [mediaDir, importDir]) if (dir) await rm(dir, { recursive: true, force: true });
});

describe("catalog importer CLI against the built server", () => {
  it("plans every create in a dry run and changes nothing", async () => {
    await writeManifest(manifest());
    // Through tsx, as `npm run cli:import-catalog` runs it: the later tests use the bundle.
    const run = await runScript(["--import", "tsx", "scripts/import-catalog.ts"], tokens.write, "--dry-run");

    expect(run.code, run.stderr).toBe(0);
    for (const line of [
      "Ingredients: 3 to create, 0 to update, 0 to skip",
      "Bottles: 2 to create, 0 to update, 0 to skip",
      "Cocktails: 2 to create, 0 to update, 0 to skip",
      "Photos: 2 to create, 0 to update, 0 to skip",
    ]) {
      expect(run.stdout).toContain(line);
    }
    expect(await rowCounts()).toEqual({ ingredients: 0, bottles: 0, cocktails: 0, recipeItems: 0, photos: 0 });
    expect(existsSync(statePath())).toBe(false);
  });

  it("imports the catalog with its photos", async () => {
    const run = await runCli(tokens.write);

    expect(run.code, run.stderr).toBe(0);
    for (const line of [
      "Ingredients: 3 created, 0 updated, 0 skipped, 0 failed",
      "Bottles: 2 created, 0 updated, 0 skipped, 0 failed",
      "Cocktails: 2 created, 0 updated, 0 skipped, 0 failed",
      "Photos: 2 created, 0 updated, 0 skipped, 0 failed",
    ]) {
      expect(run.stdout).toContain(line);
    }
    expect(await rowCounts()).toEqual(IMPORTED);

    const { ingredients, bottles, cards, highball, detail } = await catalog();
    expect(ingredients.pagination.total).toBe(3);
    expect(bottles.pagination.total).toBe(2);
    expect(cards.pagination.total).toBe(2);
    expect(ingredients.items.find((item) => item.name === "Synthetic Gin")).toMatchObject({
      stockMode: "bottle_derived",
      inStock: true,
      bottleCount: 2,
    });
    expect(ingredients.items.find((item) => item.name === "Synthetic Syrup")).toMatchObject({
      stockMode: "direct",
      inStock: true,
    });
    expect(cards.items.map((card) => card.isMakeable)).toEqual([true, true]);
    expect(detail.isMakeable).toBe(true);
    expect(detail.recipeItems).toMatchObject([
      { pinnedBottle: { brandName: PINNED_BOTTLE }, quantity: 2, isRequired: true },
      { pinnedBottle: null, quantity: 0.5, isRequired: false },
      { quantity: null, unit: "garnish" },
    ]);
    expect(detail.photos).toMatchObject([
      { isHero: true, displayOrder: 0, altText: "Placeholder red square" },
      { isHero: false, displayOrder: 1, altText: "Placeholder blue square" },
    ]);
    expect(highball.photoCount).toBe(2);
    expect(highball.heroPhoto?.id).toBe(detail.photos[0]!.id);

    const state = await readFile(statePath(), "utf8");
    for (const photo of detail.photos) expect(state).toContain(photo.id);
    expect(state).not.toContain("hb_tok_");
    expect(state).not.toContain(new URL(origin).host);
  });

  it("changes nothing when run again", async () => {
    const before = (await catalog()).detail;
    const run = await runCli(tokens.write);

    expect(run.code, run.stderr).toBe(0);
    for (const line of [
      "Ingredients: 0 created, 0 updated, 3 skipped, 0 failed",
      "Bottles: 0 created, 0 updated, 2 skipped, 0 failed",
      "Cocktails: 0 created, 0 updated, 2 skipped, 0 failed",
      "Photos: 0 created, 0 updated, 2 skipped, 0 failed",
    ]) {
      expect(run.stdout).toContain(line);
    }
    expect(await rowCounts()).toEqual(IMPORTED);
    const after = (await catalog()).detail;
    expect(after.isMakeable).toBe(true);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.photos.map(({ id, isHero, displayOrder, altText }) => ({ id, isHero, displayOrder, altText }))).toEqual(
      before.photos.map(({ id, isHero, displayOrder, altText }) => ({ id, isHero, displayOrder, altText })),
    );
  });

  it("applies an edited manifest without duplicating anything", async () => {
    const [first, second] = (await catalog()).detail.photos;
    await writeManifest(manifest(true));
    const run = await runCli(tokens.secondWrite);

    expect(run.code, run.stderr).toBe(0);
    for (const line of [
      "Ingredients: 0 created, 0 updated, 3 skipped, 0 failed",
      "Bottles: 0 created, 1 updated, 1 skipped, 0 failed",
      "Cocktails: 0 created, 1 updated, 1 skipped, 0 failed",
      "Photos: 0 created, 2 updated, 0 skipped, 0 failed",
    ]) {
      expect(run.stdout).toContain(line);
    }
    expect(await rowCounts()).toEqual(IMPORTED);

    const { ingredients, highball, detail } = await catalog();
    // The other gin bottle is still in stock: only the pin makes the cocktail unmakeable.
    expect(ingredients.items.find((item) => item.name === "Synthetic Gin")?.inStock).toBe(true);
    expect(detail.isMakeable).toBe(false);
    expect(highball.isMakeable).toBe(false);
    expect(detail.preparationNotes).toBe("Serve very cold.");
    expect(detail.preparationSteps).toEqual(["Fill a glass with ice.", "Stir twice."]);
    expect(detail.photos).toMatchObject([
      { id: second!.id, isHero: true, displayOrder: 0, altText: "Placeholder blue square" },
      { id: first!.id, isHero: false, displayOrder: 1, altText: "Placeholder red square, edited" },
    ]);
    expect(highball.heroPhoto?.id).toBe(second!.id);
  });

  // None of these may change anything, so they share one manifest and run concurrently.
  describe("with a refused credential", () => {
    let before: Awaited<ReturnType<typeof rowCounts>>;

    beforeAll(async () => {
      const changed = manifest(true);
      changed.ingredients.push({ name: "Synthetic Tonic", category: "mixer", inStock: true });
      await writeManifest(changed);
      before = await rowCounts();
    });

    it.concurrent.each([
      ["a read-only token", "403 API_TOKEN_INSUFFICIENT_SCOPE", () => tokens.read],
      ["a revoked token", "401 API_TOKEN_REVOKED", () => tokens.revoked],
      ["an unknown token", "401 API_TOKEN_INVALID", () => generateApiToken().rawToken],
    ])("stops without changing anything for %s (%s)", async (_name, refusal, token) => {
      const run = await runCli(token());

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("Import stopped:");
      expect(run.stderr).toContain(refusal);
      expect(await rowCounts()).toEqual(before);
    });
  });
});

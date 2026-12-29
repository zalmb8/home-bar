import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runImportCli } from "../../scripts/import-catalog";
import { ImportApiClient } from "../../scripts/catalog-import/api-client";
import { reconcileGallery, roundQuantity, uploadAltText } from "../../scripts/catalog-import/planner";
import { loadImportState, originKey, saveImportState, withTrackedPhoto } from "../../scripts/catalog-import/state";

const ORIGIN = "https://bar.example.com";
const TOKEN = "hb_tok_synthetic_test_value";

const jpeg = (marker: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(marker)]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/* eslint-disable @typescript-eslint/no-explicit-any -- a loose in-memory stand-in for the server */
type Row = Record<string, any>;

interface Call {
  method: string;
  path: string;
  body: any;
  key: string | null;
}

/** Enough of /api/v1 to plan against, including 24h replay of a POST's cached 201. */
class FakeServer {
  ingredients: Row[] = [];
  cocktails: Row[] = [];
  calls: Call[] = [];
  private replays = new Map<string, unknown>();
  private next = 0;
  /** Return a response to override the default handling. */
  intercept: (call: Call) => Response | undefined = () => undefined;

  id = () => `id-${++this.next}`;
  writes = () => this.calls.filter((call) => call.method !== "GET");

  fetch = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const method = init.method!;
    let body: any = init.body;
    if (typeof body === "string") body = JSON.parse(body);
    else if (body instanceof FormData) {
      // As on the wire: multipart turns line endings into CRLF.
      const alt = body.get("altText") as string | null;
      body = {
        altText: alt === null ? null : alt.replace(/\r\n?|\n/g, "\r\n"),
        isHero: body.get("isHero") === "true",
        sha: sha(Buffer.from(await (body.get("file") as Blob).arrayBuffer())),
      };
    }
    const key = (init.headers as Record<string, string>)["Idempotency-Key"] ?? null;
    const call = { method, path: url.pathname, body, key };
    this.calls.push(call);

    const override = this.intercept(call);
    if (override) return override;
    if (key && this.replays.has(key)) return Response.json(this.replays.get(key), { status: 201 });
    const result = this.handle(method, url.pathname.replace("/api/v1/", "").split("/"), body);
    if (result === undefined) return this.error(404, "NOT_FOUND");
    if (result instanceof Response) return result;
    if (key) this.replays.set(key, structuredClone(result));
    return Response.json(result, { status: method === "POST" ? 201 : 200 });
  }) as unknown as typeof fetch;

  error(status: number, code: string, message = "refused") {
    return Response.json({ error: { code, message, requestId: "req-1" } }, { status });
  }

  private page(items: Row[]) {
    return { items, pagination: { hasMore: false } };
  }

  private ingredientView(item: Row) {
    return { ...item, bottleCount: item.bottles.length };
  }

  private detail(cocktail: Row) {
    return {
      ...cocktail,
      recipeItems: cocktail.recipeItems.map((item: Row) => ({
        ...item,
        quantity: roundQuantity(item.quantity ?? null),
        ingredient: { id: item.ingredientId },
        pinnedBottle: item.pinnedBottleId ? { id: item.pinnedBottleId } : null,
      })),
      photos: [...cocktail.photos].sort((a: Row, b: Row) => a.displayOrder - b.displayOrder),
    };
  }

  private handle(method: string, [root, id, child, childId]: string[], body: any): unknown {
    if (root === "ingredients") {
      if (!id && method === "GET") return this.page(this.ingredients.map((item) => this.ingredientView(item)));
      if (!id) {
        const item = { id: this.id(), name: body.name, category: body.category, directInStock: body.inStock, bottles: [] };
        this.ingredients.push(item);
        return this.ingredientView(item);
      }
      const item = this.ingredients.find((entry) => entry.id === id);
      if (!item) return undefined;
      if (child === "bottles") {
        const bottle = { id: this.id(), ...body };
        item.bottles.push(bottle);
        return { bottle };
      }
      Object.assign(item, body, body.inStock === undefined ? {} : { directInStock: body.inStock });
      return this.ingredientView(item);
    }
    if (root === "bottles") {
      const bottle = this.ingredients.flatMap((item) => item.bottles).find((entry: Row) => entry.id === id);
      if (!bottle) return undefined;
      Object.assign(bottle, body);
      return { bottle };
    }
    if (!id) {
      if (method === "GET") return this.page(this.cocktails.map(({ id, name }) => ({ id, name })));
      const cocktail = { ...body, id: this.id(), photos: [] };
      this.cocktails.push(cocktail);
      return this.detail(cocktail);
    }
    const cocktail = this.cocktails.find((entry) => entry.id === id);
    if (!cocktail) return undefined;
    if (!child) {
      if (method === "PUT") Object.assign(cocktail, body);
      return this.detail(cocktail);
    }
    const photos: Row[] = cocktail.photos;
    if (method === "POST") {
      const hero = photos.length === 0 || body.isHero;
      if (hero) for (const photo of photos) photo.isHero = false;
      const photo = {
        id: this.id(),
        isHero: hero,
        displayOrder: Math.max(-1, ...photos.map((entry) => entry.displayOrder)) + 1,
        altText: body.altText,
        sha: body.sha,
      };
      photos.push(photo);
      return photo;
    }
    if (childId === "order") {
      const ids: string[] = body.photoIds;
      const permutation =
        ids.length === photos.length && new Set(ids).size === ids.length && photos.every((p) => ids.includes(p.id));
      if (!permutation) return this.error(422, "VALIDATION_ERROR", "not_a_permutation");
      body.photoIds.forEach((photoId: string, index: number) => {
        photos.find((photo) => photo.id === photoId)!.displayOrder = index;
      });
      return { photos };
    }
    const photo = photos.find((entry) => entry.id === childId);
    if (!photo) return undefined;
    if (body.isHero === false && photo.isHero) return this.error(422, "VALIDATION_ERROR", "hero_required");
    if (body.isHero) for (const entry of photos) entry.isHero = false;
    Object.assign(photo, body);
    return photo;
  }
}

let dir: string;
let server: FakeServer;
let out: string[];
let err: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "import-run-"));
  server = new FakeServer();
  await writeFile(path.join(dir, "a.jpg"), jpeg("a"));
  await writeFile(path.join(dir, "b.jpg"), jpeg("b"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const manifest = () => ({
  version: 1,
  ingredients: [
    { name: "Gin", category: "spirit", bottles: [{ brandName: "Example Dry", note: "tall" }] },
    { name: "Lime Juice", category: "juice", inStock: true },
  ] as Row[],
  cocktails: [
    {
      name: "Sample Gimlet",
      preparationSteps: ["Shake."],
      recipeItems: [
        { ingredient: "gin", pinnedBottle: "example dry", quantity: 0.3333, unit: "oz" },
        { ingredient: "Lime Juice", quantity: 1, unit: "oz" },
      ],
      photos: [{ file: "a.jpg", altText: "Front\nview" }, { file: "b.jpg", isHero: true }],
    },
  ] as Row[],
});

async function run(data: unknown = manifest(), flags: string[] = []) {
  const file = path.join(dir, "catalog.json");
  await writeFile(file, JSON.stringify(data));
  out = [];
  err = [];
  server.calls = [];
  return runImportCli(["--file", file, ...flags], {
    env: { HOME_BAR_ORIGIN: ORIGIN, HOME_BAR_API_TOKEN: TOKEN },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    createClient: (config) => {
      let now = 0;
      return new ImportApiClient(config, {
        fetch: server.fetch,
        now: () => now,
        sleep: async (ms) => void (now += ms),
      });
    },
  });
}

const statePath = () => path.join(dir, ".import-state.json");
const readState = () => loadImportState(statePath());
const tracked = async () => (await readState()).origins[originKey(ORIGIN)]?.photos["sample gimlet"] ?? {};
const gimlet = () => server.cocktails[0]!;
const gin = () => server.ingredients.find((item) => item.name === "Gin")!;
const uploads = () => server.calls.filter((call) => call.method === "POST" && call.path.endsWith("/photos"));
const summaryLine = (category: string) => out.find((line) => line.startsWith(`${category}:`));

describe("state file", () => {
  it("is empty when missing, round-trips atomically with mode 0600 and stores no origin", async () => {
    const file = path.join(dir, "nested", "state.json");
    expect(await loadImportState(file)).toEqual({ version: 1, origins: {} });
    const state = withTrackedPhoto(await loadImportState(file), ORIGIN, "constructor", "abc", {
      photoId: "p1",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    await saveImportState(file, state);
    expect(await loadImportState(file)).toEqual(state);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).not.toContain("example.com");
    expect(await readdir(path.dirname(file))).toEqual(["state.json"]);
  });

  it.each([["{secret-content"], ['{"version":2,"origins":{}}']])("refuses %s without quoting it", async (content) => {
    await writeFile(statePath(), content);
    expect(await run()).toBe(1);
    expect(err.join()).toContain("state file");
    expect(err.join()).not.toContain("secret-content");
    expect(server.calls).toEqual([]);
  });
});

describe("planner helpers", () => {
  it("rounds quantities as numeric(8,3) does", () => {
    expect([0.3333, 1.0005, 2, null].map(roundQuantity)).toEqual([0.333, 1.001, 2, null]);
  });

  it("collapses newlines only when the multipart CRLF form would be too long", () => {
    expect(uploadAltText("a\r\nb")).toBe("a\nb");
    expect(uploadAltText(`${"x".repeat(198)}\ny`)).toBe(`${"x".repeat(198)} y`);
  });

  it("orders managed photos first, promotes the target and never demotes", () => {
    const remote = [
      { id: "other", isHero: true, displayOrder: 0, altText: null },
      { id: "mine", isHero: false, displayOrder: 1, altText: "a\r\nb" },
    ] as never;
    expect(reconcileGallery([{ photoId: "mine", altText: "a\nb", isTarget: true }], remote)).toEqual({
      altText: [],
      heroId: "mine",
      order: ["mine", "other"],
      moved: ["mine"],
    });
  });
});

describe("sync", () => {
  it("creates everything in dependency order, then does nothing on a second run", async () => {
    expect(await run()).toBe(0);
    expect(gin().directInStock).toBe(false);
    expect(gimlet().recipeItems[0].pinnedBottleId).toBe(gin().bottles[0].id);
    // Uploaded in displayOrder; the explicit Hero wins over the first upload.
    expect(gimlet().photos.map((p: Row) => [p.sha, p.isHero])).toEqual([
      [sha(jpeg("a")), false],
      [sha(jpeg("b")), true],
    ]);
    expect(Object.keys(await tracked())).toHaveLength(2);
    expect(summaryLine("Photos")).toBe("Photos: 2 created, 0 updated, 0 skipped, 0 failed");

    expect(await run()).toBe(0);
    expect(server.writes()).toEqual([]);
    expect(summaryLine("Cocktails")).toBe("Cocktails: 0 created, 0 updated, 1 skipped, 0 failed");
    expect(summaryLine("Photos")).toBe("Photos: 0 created, 0 updated, 2 skipped, 0 failed");
  });

  it("writes nothing in --dry-run", async () => {
    expect(await run(manifest(), ["--dry-run"])).toBe(0);
    expect(server.writes()).toEqual([]);
    await expect(stat(statePath())).rejects.toThrow();
    expect(out).toContain("Ingredients: 2 to create, 0 to update, 0 to skip");
    expect(out).toContain("  create: Gin / Example Dry");
  });

  it("reports the Hero and order changes that planned uploads cause in --dry-run", async () => {
    const data = manifest();
    data.cocktails[0]!.photos = [{ file: "a.jpg", altText: "A" }];
    await run(data);
    data.cocktails[0]!.photos = [{ file: "b.jpg" }, { file: "a.jpg", altText: "A" }];

    expect(await run(data, ["--dry-run"])).toBe(0);
    expect(server.writes()).toEqual([]);
    expect(out).toContain("Photos: 1 to create, 1 to update, 0 to skip");
    expect(out).toContain("  reorder gallery: Sample Gimlet");
  });

  it("sends only changed fields and leaves omitted or bottle-derived stock alone", async () => {
    await run();
    const data = manifest();
    delete data.ingredients[1]!.inStock;
    data.ingredients[1]!.category = "other";
    data.ingredients[0]!.bottles = [];
    data.ingredients[0]!.inStock = true;
    data.cocktails[0]!.recipeItems[0]!.pinnedBottle = null;
    data.cocktails[0]!.description = "Bright.";

    expect(await run(data)).toBe(0);
    const [ingredient, cocktail, ...rest] = server.writes();
    expect(rest).toEqual([]);
    // Gin has a bottle on the server, so its inStock is never sent.
    expect(ingredient).toMatchObject({ method: "PATCH", body: { category: "other" } });
    expect(Object.keys(ingredient!.body)).toEqual(["category"]);
    expect(cocktail).toMatchObject({ method: "PUT", body: { description: "Bright." } });
  });

  it("patches direct stock and bottle fields that changed", async () => {
    await run();
    const data = manifest();
    data.ingredients[1]!.inStock = false;
    data.ingredients[0]!.bottles[0].note = null;
    expect(await run(data)).toBe(0);
    expect(server.writes().map((call) => call.body)).toEqual([{ inStock: false }, { note: null }]);
  });

  it("only creates in --create-only", async () => {
    await run();
    const data = manifest();
    data.ingredients[1]!.category = "other";
    data.cocktails[0]!.description = "Changed.";
    data.cocktails[0]!.photos[0]!.altText = "Changed";
    data.ingredients.push({ name: "Syrup", category: "syrup" });
    expect(await run(data, ["--create-only"])).toBe(0);
    expect(server.writes().map((call) => call.path)).toEqual(["/api/v1/ingredients"]);
  });

  it("reconciles altText, Hero and order without ever sending isHero false", async () => {
    await run();
    const data = manifest();
    data.cocktails[0]!.photos = [
      { file: "b.jpg", altText: "Side" },
      { file: "a.jpg", altText: "Front\r\nview", isHero: true },
    ];
    expect(await run(data)).toBe(0);
    const writes = server.writes();
    expect(writes.map((call) => call.body)).toEqual([
      { altText: "Side" },
      { isHero: true },
      { photoIds: [gimlet().photos[1].id, gimlet().photos[0].id] },
    ]);
    expect(writes.some((call) => call.body.isHero === false)).toBe(false);
  });

  it("reorders a gallery, keeping an unmanaged photo at the tail", async () => {
    await run();
    const [a, b] = gimlet().photos;
    // Added in the app, ahead of the imported photos.
    gimlet().photos.push({ id: "unmanaged", isHero: false, displayOrder: -1, altText: "Added in the app" });
    const data = manifest();
    data.cocktails[0]!.photos.reverse();

    expect(await run(data)).toBe(0);
    expect(server.writes()).toHaveLength(1);
    expect(server.writes()[0]).toMatchObject({
      method: "PUT",
      path: `/api/v1/cocktails/${gimlet().id}/photos/order`,
      body: { photoIds: [b.id, a.id, "unmanaged"] },
    });
    expect(err).toEqual([]);
  });
});

describe("untracked galleries", () => {
  it("does not upload into an unrecognised gallery, on this run or the next", async () => {
    await run();
    await rm(statePath());
    gimlet().photos[1].altText = "unrelated";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await run()).toBe(0);
      expect(uploads()).toEqual([]);
      expect(out.join("\n")).toContain("existing gallery untracked");
    }
  });

  it("matches by unique altText and records the match", async () => {
    const data = manifest();
    data.cocktails[0]!.photos = [{ file: "a.jpg", altText: "Front\nview" }];
    await run(data);
    const { id } = gimlet().photos[0];
    await rm(statePath());
    expect(await run(data)).toBe(0);
    expect(server.writes()).toEqual([]);
    expect((await tracked())[sha(jpeg("a"))]?.photoId).toBe(id);
  });
});

describe("stale Idempotency-Key replays", () => {
  it("re-creates resources whose cached 201 names something that is gone", async () => {
    await run();
    server.ingredients = [];
    server.cocktails = [];
    expect(await run()).toBe(0);
    expect(server.ingredients).toHaveLength(2);
    expect(gin().bottles).toHaveLength(1);
    expect(server.cocktails).toHaveLength(1);
    expect(gimlet().photos).toHaveLength(2);
    expect(server.writes().filter((call) => call.key?.includes("-retry-")).length).toBeGreaterThan(0);
    expect(summaryLine("Ingredients")).toContain("2 created");
    expect(summaryLine("Cocktails")).toContain("1 created");
  });

  it("counts one created cocktail when the identical request replays a deleted one", async () => {
    await run();
    // Ingredients and bottles stay, so the cocktail's body and Idempotency-Key match the first run's.
    server.cocktails = [];
    expect(await run()).toBe(0);
    const retries = server
      .writes()
      .filter((call) => call.path === "/api/v1/cocktails" && call.key?.includes("-retry-"));
    expect(retries).toHaveLength(1);
    expect(server.cocktails).toHaveLength(1);
    expect(summaryLine("Cocktails")).toContain("1 created");
  });

  it("re-uploads a deleted photo and records only the id the gallery holds", async () => {
    await run();
    const removed = gimlet().photos.shift();
    expect(await run()).toBe(0);
    expect(uploads()).toHaveLength(2);
    const { photoId } = (await tracked())[sha(jpeg("a"))]!;
    expect(photoId).not.toBe(removed.id);
    expect(gimlet().photos.map((p: Row) => p.id)).toContain(photoId);
  });

  it("re-creates a bottle deleted since its cached 201", async () => {
    await run();
    gin().bottles = [];
    gimlet().recipeItems[0].pinnedBottleId = null;
    expect(await run()).toBe(0);
    expect(gin().bottles).toHaveLength(1);
    expect(gimlet().recipeItems[0].pinnedBottleId).toBe(gin().bottles[0].id);
  });
});

describe("failures", () => {
  it("continues past a refused item and skips only its dependents", async () => {
    server.intercept = (call) =>
      call.method === "POST" && call.body?.name === "Gin"
        ? server.error(422, "VALIDATION_ERROR", `bad at ${ORIGIN} for ${TOKEN}`)
        : undefined;
    expect(await run()).toBe(1);
    expect(server.ingredients.map((item) => item.name)).toEqual(["Lime Juice"]);
    expect(summaryLine("Bottles")).toContain("1 skipped");
    expect(summaryLine("Cocktails")).toContain("1 skipped");
    expect(summaryLine("Photos")).toContain("2 skipped");
    const printed = [...out, ...err].join("\n");
    expect(printed).toContain("VALIDATION_ERROR");
    expect(printed).toContain("req-1");
    expect(printed).not.toContain(TOKEN);
    expect(printed).not.toContain("bar.example.com");
  });

  it("records a refused photo and uploads the rest", async () => {
    server.intercept = (call) =>
      call.body?.sha === sha(jpeg("a")) ? server.error(415, "UNSUPPORTED_MEDIA_TYPE") : undefined;
    expect(await run()).toBe(1);
    expect(summaryLine("Photos")).toBe("Photos: 1 created, 0 updated, 0 skipped, 1 failed");
    expect(Object.keys(await tracked())).toEqual([sha(jpeg("b"))]);
  });

  it("records a photo processing timeout and carries on with the next cocktail", async () => {
    const data = manifest();
    data.cocktails[0]!.photos = [{ file: "a.jpg" }];
    data.cocktails.push({ ...data.cocktails[0], name: "Second Sample", photos: [{ file: "b.jpg" }] });
    server.intercept = (call) =>
      call.body?.sha === sha(jpeg("a"))
        ? Response.json(
            { error: { code: "SERVICE_UNAVAILABLE", details: { reason: "image_processing_timeout" } } },
            { status: 503 },
          )
        : undefined;
    expect(await run(data)).toBe(1);
    expect(summaryLine("Photos")).toBe("Photos: 1 created, 0 updated, 0 skipped, 1 failed");
    expect(server.cocktails[1]!.photos).toHaveLength(1);
    expect(err.join()).not.toContain("Import stopped");
  });

  it("does not upload a file changed after preflight, or print its path", async () => {
    server.intercept = (call) => {
      // The cocktail is created after preflight and before any upload.
      if (call.method === "POST" && call.path === "/api/v1/cocktails") writeFileSync(path.join(dir, "a.jpg"), jpeg("z"));
      return undefined;
    };
    expect(await run()).toBe(1);
    expect(uploads().map((call) => call.body.sha)).toEqual([sha(jpeg("b"))]);
    expect(err.join()).toContain("changed after it was checked");
    expect([...out, ...err].join()).not.toContain(dir);
  });

  it.each([401, 403])("stops at once on %i", async (status) => {
    server.intercept = (call) => (call.method === "POST" ? server.error(status, "DENIED") : undefined);
    expect(await run()).toBe(1);
    expect(server.writes()).toHaveLength(1);
    expect(err.join()).toContain("Import stopped");
  });

  it("fails a broken manifest before reading the environment or the network", async () => {
    const data = manifest();
    data.cocktails[0]!.photos[0]!.file = "missing.jpg";
    expect(await run(data)).toBe(1);
    expect(server.calls).toEqual([]);
    expect(err).toEqual(["cocktails[0].photos[0].file: file does not exist"]);
  });
});

describe("stopping early", () => {
  const failOn = (path: string, status: number) => {
    server.intercept = (call) => {
      if (call.method !== "POST" || !call.path.endsWith(path)) return undefined;
      if (status === 0) throw new TypeError("fetch failed");
      return server.error(status, "UNAVAILABLE");
    };
  };

  it.each([0, 429, 503, 504])("stops at the first item on an outage (%i)", async (status) => {
    failOn("/ingredients", status);
    expect(await run()).toBe(1);
    // Only the first ingredient is tried, however often the client retries it.
    expect(new Set(server.writes().map((call) => call.body.name))).toEqual(new Set(["Gin"]));
    expect(err.join()).toContain("Import stopped");
    expect(summaryLine("Ingredients")).toContain("0 failed");
  });

  it.each([401, 503])("reports what was created before stopping on %i", async (status) => {
    failOn("/cocktails", status);
    expect(await run()).toBe(1);
    expect(summaryLine("Ingredients")).toContain("2 created");
    expect(summaryLine("Bottles")).toContain("1 created");
    expect(summaryLine("Cocktails")).toContain("0 created");
  });

  it("counts creations whose confirmation was cut off", async () => {
    server.intercept = (call) =>
      call.method === "GET" && call.path.endsWith("/ingredients") && server.ingredients.length > 0
        ? server.error(503, "UNAVAILABLE")
        : undefined;
    expect(await run()).toBe(1);
    expect(summaryLine("Ingredients")).toContain("2 created");
    expect(server.writes()).toHaveLength(2);
  });

  it("counts an uploaded photo whose confirmation hit an outage", async () => {
    let uploaded = false;
    server.intercept = (call) => {
      if (call.method === "POST" && call.path.endsWith("/photos")) uploaded = true;
      else if (uploaded && call.method === "GET" && /\/cocktails\/[^/]+$/.test(call.path)) {
        return server.error(503, "UNAVAILABLE");
      }
      return undefined;
    };
    expect(await run()).toBe(1);
    expect(uploads()).toHaveLength(1);
    expect(summaryLine("Photos")).toContain("1 created");
    expect(err.join()).toContain("Import stopped");
  });

  it("counts the photo updates made before an outage", async () => {
    await run();
    const data = manifest();
    data.cocktails[0]!.photos[0]!.altText = "New front";
    data.cocktails[0]!.photos[1]!.altText = "New side";
    let patches = 0;
    server.intercept = (call) =>
      call.method === "PATCH" && ++patches > 1 ? server.error(503, "UNAVAILABLE") : undefined;
    expect(await run(data)).toBe(1);
    expect(summaryLine("Photos")).toContain("1 updated");
    expect(err.join()).toContain("Import stopped");
  });

  it("writes nothing to the server when the state file cannot be written", async () => {
    // A dangling link: the file reads as missing, but its directory cannot be made.
    await symlink(path.join(dir, "gone", "deeper"), path.join(dir, "link"));
    expect(await run(manifest(), ["--state-file", path.join(dir, "link", "state.json")])).toBe(1);
    expect(err.join()).toContain("state file could not be written");
    expect(server.writes()).toEqual([]);
  });
});

describe("CLI", () => {
  const invoke = async (argv: string[]) => {
    const lines = { out: [] as string[], err: [] as string[] };
    const code = await runImportCli(argv, {
      env: {},
      stdout: (line) => lines.out.push(line),
      stderr: (line) => lines.err.push(line),
    });
    return { code, ...lines };
  };

  it.each([["--help"], ["-h"]])("prints usage for %s", async (flag) => {
    const result = await invoke([flag]);
    expect(result.code).toBe(0);
    expect(result.out.join()).toContain("--file <manifest.json>");
  });

  it.each([
    [[]],
    [["--token", TOKEN]],
    [[TOKEN]],
    [["--file"]],
    [["--file", "--dry-run"]],
    [["--file", "a.json", "--file", "b.json"]],
  ])("rejects %j without echoing it", async (argv) => {
    const result = await invoke(argv);
    expect(result.code).toBe(2);
    expect(result.err.join()).toContain("Usage:");
    expect(result.err.join()).not.toContain(TOKEN);
  });

  it("reports missing configuration", async () => {
    const file = path.join(dir, "empty.json");
    await writeFile(file, JSON.stringify({ version: 1, ingredients: [], cocktails: [] }));
    const result = await invoke(["--file", file]);
    expect(result.code).toBe(1);
    expect(result.err.join()).toContain("HOME_BAR_ORIGIN");
  });

  it("honours --state-file and --photos-dir", async () => {
    const elsewhere = path.join(dir, "other", "state.json");
    expect(await run(manifest(), ["--state-file", elsewhere, "--photos-dir", dir])).toBe(0);
    expect((await stat(elsewhere)).isFile()).toBe(true);
    await expect(stat(statePath())).rejects.toThrow();
  });
});

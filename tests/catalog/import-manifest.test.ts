import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MAX_ALT_TEXT, MAX_DISPLAY_ORDER } from "@/modules/catalog/openapi-catalog-photos";
import { MAX_RECIPE_ITEMS } from "@/modules/catalog/openapi-catalog-write";

import { MAX_PHOTO_BYTES, preflightCatalogManifest, type PreflightResult } from "../../scripts/catalog-import/preflight";
import * as schema from "../../scripts/catalog-import/schema";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const pngChunk = (type: string, data = Buffer.alloc(0)) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, data, Buffer.alloc(4)]);
};
const png = (...types: string[]) => Buffer.concat([PNG_SIGNATURE, ...types.map((type) => pngChunk(type))]);

const riffChunk = (type: string, data: Buffer) => {
  const head = Buffer.alloc(8);
  head.write(type, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
};
const webp = (...chunks: Buffer[]) => riffChunk("RIFF", Buffer.concat([Buffer.from("WEBP"), ...chunks]));

const ftyp = (major: string, compatible: string[] = [], declared?: number) => {
  const box = Buffer.concat([Buffer.alloc(4), Buffer.from(`ftyp${major}\0\0\0\0${compatible.join("")}`, "latin1")]);
  box.writeUInt32BE(declared ?? box.length, 0);
  return box;
};

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const OTHER_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1]);

let root: string;
let base: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "import-manifest-"));
  base = path.join(root, "bar");
  await mkdir(base);
  await writeFile(path.join(base, "a.jpg"), JPEG);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const manifest = () => ({
  version: 1,
  ingredients: [
    { name: "Example Gin", category: "spirit", bottles: [{ brandName: "Placeholder Dry" }] },
    { name: "Example Tonic", category: "mixer", inStock: true },
  ] as Record<string, unknown>[],
  cocktails: [
    {
      name: "Example Highball",
      preparationSteps: ["Build over ice."],
      recipeItems: [
        { ingredient: " example GIN ", pinnedBottle: "placeholder dry", quantity: 2, unit: "oz" },
        { ingredient: "Example Tonic", unit: "Top" },
      ] as Record<string, unknown>[],
      photos: [{ file: "a.jpg", isHero: true }] as Record<string, unknown>[],
    } as Record<string, unknown>,
  ],
});

type Manifest = ReturnType<typeof manifest>;

const run = (input: unknown) => preflightCatalogManifest({ manifest: input, photosBaseDir: base });

const found = (result: PreflightResult) => result.issues.map((issue) => `${issue.code} ${issue.path}`);

const issuesAfter = async (change: (input: Manifest) => void) => {
  const input = manifest();
  change(input);
  return found(await run(input));
};

const cocktailWith = async (fields: Record<string, unknown>) =>
  issuesAfter((input) => Object.assign(input.cocktails[0]!, fields));

const itemWith = async (fields: Record<string, unknown>) =>
  issuesAfter((input) => Object.assign(input.cocktails[0]!.recipeItems as object[], [{ ingredient: "Example Gin", quantity: 1, unit: "oz", ...fields }]));

describe("manifest schema", () => {
  it("keeps its limits equal to the server's", () => {
    expect(schema.MAX_RECIPE_ITEMS).toBe(MAX_RECIPE_ITEMS);
    expect(schema.MAX_ALT_TEXT).toBe(MAX_ALT_TEXT);
    expect(schema.MAX_PHOTO_DISPLAY_ORDER).toBe(MAX_DISPLAY_ORDER);
  });

  it("normalizes keys by trimming and lowercasing", () => {
    expect(schema.normalizeCatalogKey("\u3000 Example GIN\n")).toBe("example gin");
  });

  it("trims text, nulls empty values, dedupes tags and fills defaults", () => {
    const input = manifest();
    Object.assign(input.cocktails[0]!, {
      name: "  Example Highball\u00a0",
      description: "   ",
      baseSpirit: " GIN ",
      tags: ["Fizzy", " fizzy "],
    });
    const parsed = schema.catalogManifestSchema.parse(input);
    const cocktail = parsed.cocktails[0]!;
    expect(cocktail).toMatchObject({
      name: "Example Highball",
      description: null,
      preparationNotes: null,
      baseSpirit: "gin",
      tags: ["fizzy"],
      flavorProfiles: [],
    });
    expect(cocktail.recipeItems.map((item) => item.displayOrder)).toEqual([0, 1]);
    expect(cocktail.recipeItems[1]).toMatchObject({ quantity: null, pinnedBottle: null, isRequired: true });
    expect(cocktail.photos[0]).toMatchObject({ displayOrder: 0, altText: null });
    expect(parsed.ingredients[0]!.bottles[0]).toMatchObject({ inStock: true, note: null });
    expect(parsed.ingredients[0]!.inStock).toBeUndefined();
  });

  it("measures lengths in code points", async () => {
    expect(await cocktailWith({ name: "🍸".repeat(120) })).toEqual([]);
    expect(await cocktailWith({ name: "🍸".repeat(121) })).toEqual(["custom cocktails[0].name"]);
  });

  it.each(["a\0b", "a\ud800b", "   "])("rejects the name %j", async (name) => {
    expect(await cocktailWith({ name })).toContain("custom cocktails[0].name");
  });

  it.each([
    ["description", 500],
    ["preparationNotes", 1000],
    ["attribution", 200],
    ["baseSpirit", 50],
  ])("caps %s at %i", async (field, max) => {
    expect(await cocktailWith({ [field]: "x".repeat(max) })).toEqual([]);
    expect(await cocktailWith({ [field]: "x".repeat(max + 1) })).toEqual([`custom cocktails[0].${field}`]);
  });

  it.each([
    ["preparationSteps", []],
    ["preparationSteps", Array(31).fill("Stir.")],
    ["preparationSteps", [""]],
    ["flavorProfiles", Array.from({ length: 11 }, (_, i) => `f${i}`)],
    ["tags", Array.from({ length: 16 }, (_, i) => `t${i}`)],
    ["tags", ["x".repeat(41)]],
    ["recipeItems", []],
    ["recipeItems", Array(51).fill({ ingredient: "Example Gin", quantity: 1, unit: "oz" })],
  ])("rejects an out of range %s (%#)", async (field, value) => {
    const issues = await cocktailWith({ [field]: value });
    expect(issues.some((issue) => issue.includes(`cocktails[0].${field}`))).toBe(true);
  });

  it("caps a cocktail at 20 photos", async () => {
    const photos = Array.from({ length: 21 }, () => ({ file: "a.jpg" }));
    expect(await cocktailWith({ photos })).toContain("too_big cocktails[0].photos");
  });

  it.each([0, 10_000, Infinity, "1"])("rejects the quantity %j", async (quantity) => {
    expect((await itemWith({ quantity }))[0]).toContain("cocktails[0].recipeItems[0].quantity");
  });

  it.each([0.001, 0.125, 0.29, 1.005, 9999.999])("accepts the quantity %j", async (quantity) => {
    expect(await itemWith({ quantity })).toEqual([]);
  });

  it.each([1.2345, 1.23456, 0.0015])("rejects the quantity %j for too many decimal places", async (quantity) => {
    expect(await itemWith({ quantity })).toEqual(["custom cocktails[0].recipeItems[0].quantity"]);
  });

  it("allows a null quantity only for unmeasured units", async () => {
    expect(await itemWith({ quantity: null, unit: "To Taste" })).toEqual([]);
    expect(await itemWith({ quantity: null })).toEqual(["custom cocktails[0].recipeItems[0].quantity"]);
  });

  it("reports the quantity rule alongside another error on the same item", async () => {
    expect(await itemWith({ quantity: null, typo: 1 })).toEqual([
      "unrecognized_keys cocktails[0].recipeItems[0]",
      "custom cocktails[0].recipeItems[0].quantity",
    ]);
  });

  it("caps display orders and alt text", async () => {
    expect(await itemWith({ displayOrder: 2_147_483_648 })).toHaveLength(1);
    expect(await cocktailWith({ photos: [{ file: "a.jpg", displayOrder: 2_000_000_001 }] })).toHaveLength(1);
    expect(await cocktailWith({ photos: [{ file: "a.jpg", altText: "x".repeat(201) }] })).toHaveLength(1);
  });

  it("allows only one hero photo", async () => {
    await writeFile(path.join(base, "b.jpg"), OTHER_JPEG);
    const photos = [
      { file: "a.jpg", isHero: true },
      { file: "b.jpg", isHero: true },
    ];
    expect(await cocktailWith({ photos })).toEqual(["custom cocktails[0].photos"]);
  });

  it("rejects unknown keys at every level and other versions", async () => {
    const issues = await issuesAfter((input) => {
      Object.assign(input, { extra: 1, version: 2 });
      Object.assign(input.ingredients[1]!, { instock: true });
      Object.assign(input.ingredients[0]!.bottles as object[], [{ brandName: "Placeholder Dry", notes: "" }]);
      Object.assign(input.cocktails[0]!, { tag: [] });
      Object.assign((input.cocktails[0]!.photos as object[])[0]!, { hero: true });
    });
    expect(issues).toEqual(
      expect.arrayContaining([
        "unrecognized_keys ",
        "invalid_value version",
        "unrecognized_keys ingredients[1]",
        "unrecognized_keys ingredients[0].bottles[0]",
        "unrecognized_keys cocktails[0]",
        "unrecognized_keys cocktails[0].photos[0]",
      ]),
    );
  });
});

describe("relations", () => {
  it("accepts a valid manifest", async () => {
    const result = await run(manifest());
    expect(result).toMatchObject({ ok: true, issues: [] });
  });

  it("rejects case and whitespace duplicates", async () => {
    const issues = await issuesAfter((input) => {
      input.ingredients.push({ name: " EXAMPLE gin", category: "spirit" });
      (input.ingredients[0]!.bottles as object[]).push({ brandName: "PLACEHOLDER DRY " });
      input.cocktails.push({ ...input.cocktails[0]!, name: "example highball" });
    });
    expect(issues).toEqual([
      "duplicate_bottle ingredients[0].bottles[1].brandName",
      "duplicate_ingredient ingredients[2].name",
      "duplicate_cocktail cocktails[1].name",
    ]);
  });

  it("allows one brand name under two ingredients", async () => {
    expect(
      await issuesAfter((input) => {
        input.ingredients[1] = { name: "Example Tonic", category: "mixer", bottles: [{ brandName: "Placeholder Dry" }] };
      }),
    ).toEqual([]);
  });

  it.each([true, false])("applies Domain Rule 2 to inStock %s on a bottled ingredient", async (inStock) => {
    expect(await issuesAfter((input) => Object.assign(input.ingredients[0]!, { inStock }))).toEqual([
      "bottle_derived ingredients[0].inStock",
    ]);
  });

  it("allows inStock with an empty bottle list", async () => {
    expect(await issuesAfter((input) => Object.assign(input.ingredients[1]!, { bottles: [] }))).toEqual([]);
  });

  it("rejects unknown ingredients and bottles of another ingredient", async () => {
    expect(await itemWith({ ingredient: "Example Rum" })).toEqual([
      "unknown_ingredient cocktails[0].recipeItems[0].ingredient",
    ]);
    expect(await itemWith({ ingredient: "Example Tonic", pinnedBottle: "Placeholder Dry" })).toEqual([
      "unknown_bottle cocktails[0].recipeItems[0].pinnedBottle",
    ]);
  });

  it("rejects a repeated photo displayOrder, including a defaulted one", async () => {
    await writeFile(path.join(base, "b.jpg"), OTHER_JPEG);
    expect(await cocktailWith({ photos: [{ file: "a.jpg", displayOrder: 1 }, { file: "b.jpg" }] })).toEqual([
      "duplicate_display_order cocktails[0].photos[1].displayOrder",
    ]);
  });

  it("collects schema, relation and photo issues together", async () => {
    const issues = await issuesAfter((input) => {
      input.ingredients[0]!.category = "beer";
      input.ingredients[0]!.inStock = true;
      input.cocktails[0]!.photos = [{ file: "missing.jpg" }];
    });
    expect(issues).toEqual([
      "invalid_value ingredients[0].category",
      "bottle_derived ingredients[0].inStock",
      "photo_not_found cocktails[0].photos[0].file",
    ]);
  });

  it.each([null, [], "x", { version: 1, ingredients: [null], cocktails: [{ photos: [null] }] }])(
    "survives the malformed input %j",
    async (input) => {
      expect((await run(input)).ok).toBe(false);
    },
  );
});

describe("photo files", () => {
  const photoIssues = async (file: string) =>
    (await cocktailWith({ photos: [{ file }] })).map((issue) => issue.split(" ")[0]);

  const checkBytes = async (bytes: Buffer) => {
    await writeFile(path.join(base, "p.bin"), bytes);
    const input = manifest();
    input.cocktails[0]!.photos = [{ file: "p.bin" }];
    return run(input);
  };

  it.each([
    ["JPEG", JPEG, "image/jpeg"],
    ["PNG", png("IHDR", "IDAT", "IEND"), "image/png"],
    ["PNG with a late acTL", png("IHDR", "IDAT", "acTL"), "image/png"],
    ["WebP", webp(riffChunk("VP8 ", Buffer.alloc(3))), "image/webp"],
    ["still VP8X WebP", webp(riffChunk("VP8X", Buffer.alloc(10))), "image/webp"],
    ["HEIC", ftyp("heic", ["mif1"]), "image/heic"],
    ["HEIF", ftyp("mif1"), "image/heif"],
  ])("accepts a %s and reports its digest", async (_name, bytes, mimeType) => {
    const result = await checkBytes(bytes);
    expect(result.ok && result.photos).toEqual([
      {
        cocktailIndex: 0,
        photoIndex: 0,
        absolutePath: expect.stringMatching(/p\.bin$/),
        byteSize: bytes.length,
        mimeType,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    ]);
  });

  it.each([
    ["GIF", Buffer.from("GIF89a")],
    ["APNG", png("IHDR", "acTL", "IDAT")],
    ["animated VP8X WebP", webp(riffChunk("VP8X", Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0])))],
    ["WebP with an ANIM chunk", webp(riffChunk("VP8 ", Buffer.alloc(3)), riffChunk("ANIM", Buffer.alloc(6)))],
    ["AVIF", ftyp("avif", ["mif1"])],
    ["ftyp with an unknown brand", ftyp("isom")],
    ["ftyp with a short box", ftyp("heic", [], 12)],
    ["ftyp with an oversized box", ftyp("heic", [], 4097)],
  ])("rejects a %s", async (_name, bytes) => {
    expect(found(await checkBytes(bytes))).toEqual(["photo_unsupported_format cocktails[0].photos[0].file"]);
  });

  it("caps the size and rejects an empty file", async () => {
    const atCap = Buffer.alloc(MAX_PHOTO_BYTES);
    JPEG.copy(atCap);
    expect((await checkBytes(atCap)).ok).toBe(true);
    for (const bytes of [Buffer.concat([atCap, Buffer.alloc(1)]), Buffer.alloc(0)]) {
      expect(found(await checkBytes(bytes))).toEqual(["photo_size cocktails[0].photos[0].file"]);
    }
  });

  it("rejects paths that are absolute or leave the photo directory", async () => {
    await writeFile(path.join(root, "outside.jpg"), JPEG);
    expect(await photoIssues(path.join(base, "a.jpg"))).toEqual(["photo_absolute_path"]);
    expect(await photoIssues("C:\\photos\\a.jpg")).toEqual(["photo_absolute_path"]);
    expect(await photoIssues("C:a.jpg")).toEqual(["photo_absolute_path"]);
    expect(await photoIssues("../outside.jpg")).toEqual(["photo_outside_base"]);
    expect(await photoIssues("x/../../outside.jpg")).toEqual(["photo_outside_base"]);
    expect(await photoIssues("..")).toEqual(["photo_outside_base"]);
    expect(await photoIssues("")).toEqual(["custom"]);
    expect(await photoIssues("a\0.jpg")).toEqual(["custom"]);
    expect(await photoIssues(".")).toEqual(["photo_not_regular_file"]);
  });

  it("rejects symlinks that escape the photo directory and follows those that do not", async () => {
    await writeFile(path.join(root, "outside.jpg"), JPEG);
    await symlink(path.join(root, "outside.jpg"), path.join(base, "file-link.jpg"));
    await symlink(root, path.join(base, "dir-link"));
    await symlink(path.join(base, "a.jpg"), path.join(base, "inside.jpg"));
    expect(await photoIssues("file-link.jpg")).toEqual(["photo_outside_base"]);
    expect(await photoIssues("dir-link/outside.jpg")).toEqual(["photo_outside_base"]);
    expect(await photoIssues("inside.jpg")).toEqual([]);
  });

  it("rejects one file listed twice in a cocktail, however it is spelled", async () => {
    await symlink(path.join(base, "a.jpg"), path.join(base, "alias.jpg"));
    for (const second of ["./a.jpg", "alias.jpg"]) {
      expect(await cocktailWith({ photos: [{ file: "a.jpg" }, { file: second }] })).toEqual([
        "duplicate_photo_file cocktails[0].photos[1].file",
      ]);
    }
  });

  it("rejects byte-identical copies in one cocktail", async () => {
    await writeFile(path.join(base, "copy.jpg"), JPEG);
    expect(await cocktailWith({ photos: [{ file: "a.jpg" }, { file: "copy.jpg" }] })).toEqual([
      "duplicate_photo_file cocktails[0].photos[1].file",
    ]);
  });

  it("reports an unavailable photo directory once", async () => {
    const result = await preflightCatalogManifest({ manifest: manifest(), photosBaseDir: path.join(root, "none") });
    expect(found(result)).toEqual(["photos_base_dir_unavailable photosBaseDir"]);
  });
});

describe("manifest file", () => {
  const fromFile = async (content: string | Buffer, photosBaseDir?: string) => {
    const manifestPath = path.join(base, "catalog.json");
    await writeFile(manifestPath, content);
    return preflightCatalogManifest({ manifestPath, photosBaseDir });
  };

  it("resolves photos against the manifest's directory by default", async () => {
    expect((await fromFile(JSON.stringify(manifest()))).ok).toBe(true);
    expect(found(await fromFile(JSON.stringify(manifest()), root))).toEqual([
      "photo_not_found cocktails[0].photos[0].file",
    ]);
  });

  it("reports unreadable and malformed manifests without quoting them", async () => {
    const malformed = await fromFile('{"secret-marker": ');
    expect(found(malformed)).toEqual(["invalid_json "]);
    expect(JSON.stringify(malformed)).not.toContain("secret-marker");
    expect(found(await fromFile(Buffer.from([0xff, 0xfe, 0x00])))).toEqual(["manifest_unreadable "]);
    expect(found(await preflightCatalogManifest({ manifestPath: path.join(root, "none.json") }))).toEqual([
      "manifest_unreadable ",
    ]);
  });
});

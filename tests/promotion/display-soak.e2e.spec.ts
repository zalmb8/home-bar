// VER-006 T22-T23 (STR-033): the 8-hour-equivalent display soak and the offline preload skip.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Page, type Route } from "@playwright/test";
import sharp from "sharp";
import { v7 as uuidv7 } from "uuid";

import { closeSeedDb, ORIGIN } from "../support/sessions";
import {
  activeSlide,
  auditPromotion,
  coHost,
  instrument,
  pairDisplay,
  pairingCode,
  probe,
  recordText,
  resetPromotionState,
  seedCocktail,
  seedComment,
  setRotation,
  slideName,
  storedData,
} from "./support/display-helpers";

test.skip(({ viewport }) => viewport?.width !== 1920, "1080p suite: runs under display-1080p");

const HEAP_LIMIT = 25 * 1024 * 1024;

test.beforeEach(resetPromotionState);
test.afterAll(async () => {
  await resetPromotionState();
  await closeSeedDb();
});

test("no file of the display uses setInterval", () => {
  for (const directory of ["src/components/promotion", "src/modules/promotion/client"]) {
    const files = readdirSync(join(process.cwd(), directory), { recursive: true, encoding: "utf8" });
    const sources = files.filter((file) => /\.tsx?$/.test(file));
    expect(sources.length, directory).toBeGreaterThan(0);
    const offenders = sources.filter((file) =>
      /\bsetInterval\b/.test(readFileSync(join(process.cwd(), directory, file), "utf8")),
    );
    expect(offenders, directory).toEqual([]);
  }
});

/** Heap after a forced collection, so the figure is retained memory and not garbage. */
async function heapMeter(page: Page) {
  const session = await page.context().newCDPSession(page);
  await session.send("Performance.enable");
  return async () => {
    await session.send("HeapProfiler.collectGarbage");
    const { metrics } = await session.send("Performance.getMetrics");
    return metrics.find((metric) => metric.name === "JSHeapUsedSize")!.value;
  };
}

const mediaCounts = (media: string[]) => ({
  heroes: media.filter((path) => path.startsWith("/api/v1/media/cocktails/")).length,
  avatars: media.filter((path) => path.startsWith("/api/v1/media/avatars/")).length,
});

const nodeCount = (page: Page) => page.evaluate(() => document.querySelectorAll("*").length);

// ---------------------------------------------------------------------------
// T22: a synthetic deck and media served to the browser's own clock
// ---------------------------------------------------------------------------

const DISTINCT = 120;
const DECK_SLIDES = 110;
const BUCKET_S = 1350;
const BASE_MS = Date.parse("2027-01-01T00:00:00Z");

interface Library {
  heroes: { path: string; body: Buffer }[];
  avatars: { path: string; body: Buffer }[];
}

/** How many images are encoded at once. */
const ENCODE_BATCH = 20;

async function buildLibrary(): Promise<Library> {
  const heroes: Library["heroes"] = [];
  const avatars: Library["avatars"] = [];
  const hero = async () => ({
    path: `/api/v1/media/cocktails/${uuidv7()}/display`,
    // Noise keeps each hero far above the avatar size.
    body: await sharp(randomBytes(96 * 72 * 3), { raw: { width: 96, height: 72, channels: 3 } }).webp().toBuffer(),
  });
  const avatar = async (i: number) => ({
    path: `/api/v1/media/avatars/${uuidv7()}/${i.toString(16).padStart(16, "0")}`,
    body: await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: i * 2, g: 90, b: 160 } } })
      .webp()
      .toBuffer(),
  });
  for (let start = 0; start < DISTINCT; start += ENCODE_BATCH) {
    const batch = Array.from({ length: Math.min(ENCODE_BATCH, DISTINCT - start) }, (_, offset) => start + offset);
    heroes.push(...(await Promise.all(batch.map(hero))));
    avatars.push(...(await Promise.all(batch.map(avatar))));
  }
  return { heroes, avatars };
}

function syntheticDeck(library: Library, version: number, nowMs: number) {
  const nowS = Math.floor(nowMs / 1000);
  const bucket = Math.floor(nowS / BUCKET_S);
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const qr = (name: string) => `${ORIGIN}/enter/qr?t=${bucket}.${name}`;
  const slides = Array.from({ length: DECK_SLIDES }, (_, position) => {
    const i = (version + position) % DISTINCT;
    const cocktailId = `cocktail-${i}`;
    return {
      cocktailId,
      name: `Synthetic ${i}`,
      description: `Deck version ${version}`,
      isPinned: false,
      tags: [],
      keyIngredients: ["Gin", "Lemon", "Syrup", "Soda"],
      heroPhoto: { photoId: `photo-${i}`, displayUrl: library.heroes[i]!.path, width: 96, height: 72 },
      aggregateRating: { averageRating: 4.5, reviewCount: 2 },
      highRaterComments: [0, 1].map((n) => ({
        reviewId: `review-${i}-${n}`,
        cocktailId,
        rating: 5,
        comment: `Comment ${n} on ${i}`,
        authorDisplayName: `Guest ${n}`,
        authorAvatarUrl: library.avatars[(i + n) % DISTINCT]!.path,
        createdAt: iso(0),
        updatedAt: iso(0),
      })),
      qrUrl: qr(cocktailId),
    };
  });
  return {
    etag: `"v${version}-b${bucket}"`,
    bucket,
    deck: {
      deckVersion: `v${version}-b${bucket}`,
      serverTime: iso(nowS),
      qrTokenExpiresAt: iso((bucket + 2) * BUCKET_S),
      rotationSettings: { slideDurationSeconds: 15, rotateCommentsWithinSlide: true, commentRotationSeconds: 5 },
      standbyQrUrl: qr("standby"),
      slides,
    },
  };
}

test.describe("T22", () => {
  test.use({ serviceWorkers: "block" });

  test("8 hours of slides, check-ins, QR buckets, deck diffs and 503s stay bounded", async ({
    browser,
    context,
    page,
  }) => {
    test.setTimeout(45 * 60_000);
    const library = await buildLibrary();
    const media = new Map([...library.heroes, ...library.avatars].map((item) => [item.path, item.body]));
    await pairDisplay(browser, context);

    let virtualNow = BASE_MS;
    let checkIns = 0;
    let notModified = 0;
    let dropped = 0;
    let revoked = false;
    const buckets = new Set<number>();
    await page.route("**/api/v1/promotion/deck", async (route: Route) => {
      if (revoked) {
        return route.fulfill({ status: 401, json: { error: { code: "DISPLAY_SESSION_REVOKED", message: "x" } } });
      }
      checkIns += 1;
      if (checkIns % 40 === 0) {
        dropped += 1;
        return route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE", message: "x" } } });
      }
      const { etag, bucket, deck } = syntheticDeck(library, Math.floor(checkIns / 10), virtualNow);
      buckets.add(bucket);
      if (route.request().headers()["if-none-match"] === etag) {
        notModified += 1;
        return route.fulfill({ status: 304, headers: { ETag: etag } });
      }
      return route.fulfill({ status: 200, headers: { ETag: etag }, json: deck });
    });
    await page.route("**/api/v1/media/**", (route) => {
      const body = media.get(new URL(route.request().url()).pathname);
      return body ? route.fulfill({ status: 200, contentType: "image/webp", body }) : route.fulfill({ status: 404 });
    });
    await page.addInitScript(() => {
      // Lets the driver wait for a check-in to land before virtual time moves past its 10s timeout.
      const real = window.fetch.bind(window);
      const state = { pending: 0 };
      Object.assign(window, { __deck: state });
      window.fetch = async (input, init) => {
        if (!String(input).includes("/promotion/deck")) return real(input, init);
        state.pending += 1;
        try {
          return await real(input, init);
        } finally {
          state.pending -= 1;
        }
      };
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.clock.install({ time: BASE_MS });
    await page.clock.pauseAt(BASE_MS + 1_000);
    // After the clock: installing it replaces window.setInterval, and with it any counter already there.
    await instrument(page);
    virtualNow = BASE_MS + 1_000;
    const started = Date.now();
    await page.goto("/promotion");
    await expect(slideName(page)).toBeVisible({ timeout: 30_000 });
    const readHeap = await heapMeter(page);

    /** Moves the page's clock. The caller then waits for any check-in to land before moving it again. */
    const runFor = async (ms: number) => {
      virtualNow += ms;
      await page.clock.runFor(ms);
    };
    const checkInLanded = () =>
      page.waitForFunction(() => (window as unknown as { __deck: { pending: number } }).__deck.pending === 0);
    const advance = async (ms: number) => {
      await runFor(ms);
      await checkInLanded();
    };
    /** What is on screen, read in one go, once any check-in has landed and both heroes are loaded. */
    const steadySample = async () => {
      const handle = await page.waitForFunction(() => {
        const state = window as unknown as {
          __deck: { pending: number };
          __probe: { live: Record<string, number> };
        };
        const sizes = Object.values(state.__probe.live);
        if (state.__deck.pending !== 0 || sizes.filter((size) => size >= 2_000).length !== 2) return false;
        return {
          name: document.querySelector('[data-testid^="slot-"][data-active="true"] h2')?.textContent ?? "",
          nodes: document.querySelectorAll("*").length,
          now: Date.now(),
          qrs: [...document.querySelectorAll("[data-qr-value]")].map((el) => el.getAttribute("data-qr-value")!),
        };
      }, undefined, { timeout: 20_000 });
      const sample = await handle.jsonValue();
      await handle.dispose();
      // The predicate never resolves with `false`.
      return sample as Exclude<typeof sample, false>;
    };
    const WARMUP = 20;
    let transitions = 0;
    let baselineNodes = 0;
    let baselineHeap = 0;
    let minNodes = Infinity;
    let maxNodes = 0;
    let peakHeroCache = 0;
    let peakAvatarCache = 0;
    let expiredQrs = 0;
    let codesRead = 0;
    let previous = (await slideName(page).textContent())!;

    while (transitions < 2_000 || checkIns < 960 || buckets.size < 23) {
      // Past the crossfade: the retired slot is gone and the next hero is loading.
      await runFor(600);
      let steady = await steadySample();
      // A check-in that drops the slide on screen advances at once, with the clock then stopped mid-crossfade
      // and every later transition landing on this sample. One more step retires the old slot and undoes that.
      if (steady.name !== previous) {
        await advance(600);
        steady = await steadySample();
      }
      for (const value of steady.qrs) {
        codesRead += 1;
        const bucket = Number(new URL(value).searchParams.get("t")!.split(".")[0]);
        if ((bucket + 2) * BUCKET_S * 1000 <= steady.now) expiredQrs += 1;
      }
      if (transitions === WARMUP) {
        baselineNodes = steady.nodes;
        baselineHeap = await readHeap();
      }
      if (transitions >= WARMUP) {
        minNodes = Math.min(minNodes, steady.nodes);
        maxNodes = Math.max(maxNodes, steady.nodes);
      }
      if (transitions % 100 === 0) {
        const counts = mediaCounts((await storedData(page)).media);
        peakHeroCache = Math.max(peakHeroCache, counts.heroes);
        peakAvatarCache = Math.max(peakAvatarCache, counts.avatars);
      }
      // The rest of the 15s slide. No step may reach the display's 5s storage timeout: a media write still
      // running is then given up on, the next one overlaps it and the cache can pass its ceiling.
      await advance(4_800);
      await advance(4_800);
      await runFor(4_800);
      // A slide that never changes here is a frozen timer and fails the run.
      // Compared with the name from before the 600ms step: a check-in in that step can drop the slide
      // on screen and advance at once, and the next change then falls after the clock stops.
      const changed = await page.waitForFunction(
        (before) => {
          if ((window as unknown as { __deck: { pending: number } }).__deck.pending !== 0) return false;
          const now = document.querySelector('[data-testid^="slot-"][data-active="true"] h2')?.textContent;
          return now && now !== before ? now : false;
        },
        previous,
        { timeout: 20_000 },
      );
      // The predicate never resolves with `false`.
      previous = (await changed.jsonValue()) as string;
      await changed.dispose();
      transitions += 1;
    }

    const heapDelta = (await readHeap()) - baselineHeap;
    const finalCounts = mediaCounts((await storedData(page)).media);
    const measured = await probe(page);

    revoked = true;
    for (let i = 0; i < 20 && (await pairingCode(page).count()) === 0; i += 1) await advance(5_000);
    await expect(pairingCode(page)).toBeVisible();
    const afterUnmount = Object.keys((await probe(page)).live).length;

    const report = {
      transitions,
      checkIns,
      notModified,
      dropped503: dropped,
      qrBuckets: buckets.size,
      virtualHours: Number(((virtualNow - BASE_MS) / 3_600_000).toFixed(2)),
      domNodes: { baseline: baselineNodes, min: minNodes, max: maxNodes },
      objectUrls: { created: measured.created, peakHero: measured.peakHero, peakTotal: measured.peakTotal, afterUnmount },
      cache: { peakHeroes: peakHeroCache, peakAvatars: peakAvatarCache, final: finalCounts },
      heapDeltaMB: Number((heapDelta / 1024 / 1024).toFixed(2)),
      setIntervalCalls: measured.setIntervalCalls,
      codesRead,
      expiredQrs,
      pageErrors: errors.length,
      runSeconds: Math.round((Date.now() - started) / 1000),
    };
    console.log(`T22 ${JSON.stringify(report)}`);

    expect(transitions).toBeGreaterThanOrEqual(2_000);
    expect(checkIns).toBeGreaterThanOrEqual(960);
    expect(buckets.size - 1).toBeGreaterThanOrEqual(22);
    expect(maxNodes).toBeLessThanOrEqual(baselineNodes * 1.05);
    expect(minNodes).toBeGreaterThanOrEqual(baselineNodes * 0.95);
    expect(measured.peakHero).toBeLessThanOrEqual(2);
    // Each synthetic slide has two reviewers with their own avatar.
    expect(measured.peakTotal).toBeLessThanOrEqual(2 + 2);
    expect(afterUnmount).toBe(0);
    for (const count of [peakHeroCache, peakAvatarCache, finalCounts.heroes, finalCounts.avatars]) {
      expect(count).toBeLessThanOrEqual(100);
    }
    // The 110-slide deck overfills both ceilings, so a near-empty cache is a failure too.
    expect(finalCounts.heroes).toBeGreaterThan(90);
    expect(finalCounts.avatars).toBeGreaterThan(90);
    expect(heapDelta).toBeLessThan(HEAP_LIMIT);
    expect(measured.setIntervalCalls).toBe(0);
    // At least one code on screen for every transition, or the expiry count has checked nothing.
    expect(codesRead).toBeGreaterThanOrEqual(transitions);
    expect(expiredQrs).toBe(0);
    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T23: a next slide whose photo cannot be had
// ---------------------------------------------------------------------------

const CORRUPT_BYTES = 4_096;

for (const failure of ["uncached and unreachable", "corrupt"] as const) {
  test(`T23: a next Hero Photo that is ${failure} is skipped without a broken frame`, async ({ browser, context, page }) => {
    await seedCocktail("Alpha Fizz");
    const bravo = await seedCocktail("Bravo Smash");
    await seedCocktail("Charlie Flip");
    await setRotation({ slide: 5 });
    await pairDisplay(browser, context);
    // The clock keeps running by itself; it is only skipped forward over each slide's hold.
    await page.clock.install();
    // After the clock, which replaces window.setInterval.
    await instrument(page);
    const audit = auditPromotion(context);
    let blocked = 0;
    // Blocked from the first sync, so it never reaches the media cache.
    await page.route(`**${bravo.displayPath}`, (route) => {
      blocked += 1;
      return failure === "corrupt"
        ? route.fulfill({ status: 200, contentType: "image/webp", body: randomBytes(CORRUPT_BYTES) })
        : route.abort("failed");
    });
    const warnings: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "warning") warnings.push(message.text());
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto("/promotion");
    await expect(slideName(page)).toHaveText("Alpha Fizz", { timeout: 15_000 });
    const seen = await recordText(page);
    if (failure !== "corrupt") {
      await expect.poll(async () => (await storedData(page)).media.length, { timeout: 20_000 }).toBe(2);
      expect((await storedData(page)).media).not.toContain(bravo.displayPath);
      await context.setOffline(true);
    }

    for (const name of ["Charlie Flip", "Alpha Fizz", "Charlie Flip"]) {
      await page.clock.runFor(5_000);
      await expect(slideName(page)).toHaveText(name, { timeout: 10_000 });
      const image = activeSlide(page).getByRole("img", { name });
      expect(await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    }
    expect(await seen()).not.toContain("Bravo Smash");
    expect(blocked).toBeGreaterThan(0);
    expect(warnings.join("\n")).toContain("Skipping a slide");
    // The visible hero and at most one preload: nothing left over from the failed one.
    const { live } = await probe(page);
    expect(Object.keys(live).length).toBeLessThanOrEqual(2);
    // Two URLs could also be one visible hero and one leak of the corrupt body.
    if (failure === "corrupt") expect(Object.values(live)).not.toContain(CORRUPT_BYTES);
    expect(errors).toEqual([]);
    expect(await audit()).toContain("/api/v1/promotion/deck");
  });
}

// ---------------------------------------------------------------------------
// Opt-in real-time soak (NFR-003): SOAK_REALTIME_MINUTES=480
// ---------------------------------------------------------------------------

const realtimeMinutes = Number(process.env.SOAK_REALTIME_MINUTES ?? 0);

if (realtimeMinutes > 0) {
  test("real-time soak against the real routes", async ({ browser, context, page }) => {
    test.setTimeout((realtimeMinutes + 5) * 60_000);
    for (const [index, name] of ["Alpha Fizz", "Bravo Smash", "Charlie Flip"].entries()) {
      const cocktail = await seedCocktail(name, { hue: index * 110 });
      await seedComment(cocktail.id, `Guest ${index}`, `First on ${name}`, { avatar: true });
      await seedComment(cocktail.id, `Regular ${index}`, `Second on ${name}`, { avatar: true, ageMinutes: 5 });
    }
    await setRotation({ slide: 15 });
    const displayId = await pairDisplay(browser, context);
    await instrument(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("/promotion");
    await expect(slideName(page)).toBeVisible({ timeout: 15_000 });
    // The baseline is read where every later sample is: 1s after a transition, the outgoing slide gone.
    // A fixed wait can land in a crossfade, with both slides in the DOM.
    for (let warmUp = 0; warmUp < 2; warmUp += 1) {
      const shown = await slideName(page).textContent();
      await expect(slideName(page)).not.toHaveText(shown!, { timeout: 25_000 });
    }
    await page.waitForTimeout(1_000);
    const readHeap = await heapMeter(page);
    const baselineHeap = await readHeap();
    const baselineNodes = await nodeCount(page);

    const end = Date.now() + realtimeMinutes * 60_000;
    let previous = await slideName(page).textContent();
    let transitions = 0;
    let codesRead = 0;
    let expiredQrs = 0;
    let heapDelta = 0;
    while (Date.now() < end) {
      await expect(slideName(page)).not.toHaveText(previous!, { timeout: 25_000 });
      previous = await slideName(page).textContent();
      await page.waitForTimeout(1_000);
      expect(Math.abs((await nodeCount(page)) - baselineNodes)).toBeLessThanOrEqual(baselineNodes * 0.05);
      const measured = await probe(page);
      expect(measured.peakHero).toBeLessThanOrEqual(2);
      // Two heroes and the incoming slide's two reviewers.
      expect(measured.peakTotal).toBeLessThanOrEqual(2 + 2);
      expect(measured.setIntervalCalls).toBe(0);
      // A Rolling QR Token is `qr1.<payload>.<mac>`, and the payload carries its expiry.
      const { codes, now } = await page.evaluate(() => ({
        codes: [...document.querySelectorAll("[data-qr-value]")].map((el) => el.getAttribute("data-qr-value")!),
        now: Date.now(),
      }));
      for (const code of codes) {
        const payload = new URL(code).searchParams.get("t")!.split(".")[1]!;
        const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { exp: number };
        codesRead += 1;
        if (!(exp * 1000 > now)) expiredQrs += 1;
      }
      expect(expiredQrs).toBe(0);
      transitions += 1;
      const counts = mediaCounts((await storedData(page)).media);
      expect(Math.max(counts.heroes, counts.avatars)).toBeLessThanOrEqual(100);
      heapDelta = (await readHeap()) - baselineHeap;
      expect(heapDelta).toBeLessThan(HEAP_LIMIT);
    }
    const measured = await probe(page);
    const counts = mediaCounts((await storedData(page)).media);
    const nodes = await nodeCount(page);

    const host = await coHost(browser);
    expect((await host.delete(`/api/v1/promotion/displays/${displayId}`)).status()).toBe(200);
    await host.close();
    await expect(pairingCode(page)).toBeVisible({ timeout: 45_000 });
    const afterUnmount = Object.keys((await probe(page)).live).length;
    console.log(
      `SOAK ${JSON.stringify({
        minutes: realtimeMinutes,
        transitions,
        domNodes: { baseline: baselineNodes, final: nodes },
        objectUrls: { created: measured.created, peakHero: measured.peakHero, peakTotal: measured.peakTotal, afterUnmount },
        cache: counts,
        heapDeltaMB: Number((heapDelta / 1024 / 1024).toFixed(2)),
        setIntervalCalls: measured.setIntervalCalls,
        codesRead,
        expiredQrs,
        pageErrors: errors.length,
      })}`,
    );
    // The avatars and codes were really there to be counted.
    expect(measured.peakTotal).toBeGreaterThanOrEqual(3);
    expect(counts.avatars).toBe(6);
    expect(codesRead).toBeGreaterThanOrEqual(transitions);
    expect(afterUnmount).toBe(0);
    expect(errors).toEqual([]);
  });
}

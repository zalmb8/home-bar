// The post-deploy smoke check run by .github/workflows/cd.yml, against a fake deployment.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { main, parseAppOrigin, runSmoke } from "../../scripts/cd-smoke.mjs";

const ORIGIN = "https://bar.example.test";
const HEALTHY = { status: "ok", checks: { postgres: "ok", libheif: "ok" } };
const HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
  "x-request-id": `req_${"0a".repeat(16)}`,
};
const FAST = { intervalMs: 1 };

type Routes = Partial<Record<"health" | "gate" | "cocktails", () => Response>>;

function deployment(routes: Routes = {}) {
  const handlers = {
    "/api/health": routes.health ?? (() => Response.json(HEALTHY)),
    "/gate": routes.gate ?? (() => new Response("gate", { headers: HEADERS })),
    "/api/v1/cocktails": routes.cocktails ?? (() => new Response("{}", { status: 401 })),
  };
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    void init;
    return handlers[new URL(String(input)).pathname as keyof typeof handlers]();
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runSmoke", () => {
  it("passes a healthy, locked-down deployment without credentials or redirects", async () => {
    const fetchImpl = deployment();
    const result = await runSmoke(ORIGIN, { fetchImpl, ...FAST });

    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => check.ok)).toEqual([true, true, true]);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${ORIGIN}/api/health`,
      `${ORIGIN}/gate`,
      `${ORIGIN}/api/v1/cocktails`,
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({ redirect: "manual" });
      expect(init?.headers).toBeUndefined();
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("retries until the deployment is healthy", async () => {
    let calls = 0;
    const fetchImpl = deployment({
      health: () => {
        calls += 1;
        if (calls === 1) throw new TypeError("fetch failed");
        if (calls === 2) return new Response("<html>starting</html>", { status: 502 });
        if (calls === 3) return Response.json({ ...HEALTHY, checks: { postgres: "ok", libheif: "unavailable" } });
        return Response.json(HEALTHY);
      },
    });

    const result = await runSmoke(ORIGIN, { fetchImpl, ...FAST });

    expect(result.ok).toBe(true);
    expect(result.checks[0]?.detail).toBe("healthy on attempt 4");
  });

  it("gives up after 12 attempts and still runs the other checks", async () => {
    const fetchImpl = deployment({
      health: () => Response.json({ status: "degraded", checks: { postgres: "unavailable", libheif: "ok" } }, { status: 503 }),
    });

    const result = await runSmoke(ORIGIN, { fetchImpl, ...FAST });

    expect(result.ok).toBe(false);
    expect(result.checks.map((check) => check.ok)).toEqual([false, true, true]);
    expect(result.checks[0]?.detail).toContain("checks.postgres is not ok");
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/api/health"))).toHaveLength(12);
  });

  it("stops retrying at the deadline", async () => {
    const fetchImpl = deployment({ health: () => new Response(null, { status: 503 }) });

    const result = await runSmoke(ORIGIN, { fetchImpl, deadlineMs: 50, intervalMs: 100 });

    expect(result.checks[0]?.detail).toContain("after 1 attempts");
  });

  it.each(Object.keys(HEADERS))("fails when %s is missing", async (name) => {
    const headers = { ...HEADERS };
    delete headers[name];
    const fetchImpl = deployment({ gate: () => new Response("gate", { headers }) });

    const result = await runSmoke(ORIGIN, { fetchImpl, ...FAST });

    expect(result.ok).toBe(false);
    expect(result.checks[1]?.detail).toBe(`${name} missing or wrong`);
  });

  it("fails when /gate redirects", async () => {
    const fetchImpl = deployment({
      gate: () => new Response(null, { status: 307, headers: { ...HEADERS, location: "https://elsewhere.test/" } }),
    });

    const result = await runSmoke(ORIGIN, { fetchImpl, ...FAST });

    expect(result.checks[1]).toMatchObject({ ok: false, detail: "HTTP 307" });
  });
});

describe("main", () => {
  it("fails on an unauthenticated 200 without printing the body, and writes the summary", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = await mkdtemp(path.join(tmpdir(), "homebar-cd-smoke-"));
    const summary = path.join(dir, "summary.md");
    const fetchImpl = deployment({ cocktails: () => Response.json({ items: ["private-negroni"] }) });

    try {
      const code = await main(
        { PRODUCTION_APP_ORIGIN: ORIGIN, SMOKE_ENVIRONMENT: "production", GITHUB_STEP_SUMMARY: summary },
        { fetchImpl, ...FAST },
      );

      expect(code).toBe(1);
      const written = await readFile(summary, "utf8");
      expect(written).toContain("## CD smoke verification: production");
      expect(written).toContain("| GET /api/v1/cocktails is private | **FAIL** | expected HTTP 401, got 200 |");
      expect(written + log.mock.calls.join("\n")).not.toContain("private-negroni");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exits 0 on a full pass", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(main({ APP_ORIGIN: ORIGIN }, { fetchImpl: deployment(), ...FAST })).resolves.toBe(0);
  });

  it.each([
    [undefined, "APP_ORIGIN is not configured. Set APP_ORIGIN=https://bar.example.com in the environment."],
    ["", "APP_ORIGIN is not configured. Set APP_ORIGIN=https://bar.example.com in the environment."],
    ["http://bar.example.test", "must start with https://"],
    ["https://bar.example.test/", "trailing slash"],
    ["https://user:hunter2@bar.example.test", "must not contain credentials"],
    ["https://bar.example.test/gate", "remove any path"],
    ["https://bar.example.test?x=1", "remove any path"],
    ["https://", "trailing slash"],
  ])("rejects APP_ORIGIN %j before sending any request", async (value, message) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchImpl = deployment();

    await expect(main({ APP_ORIGIN: value }, { fetchImpl })).resolves.toBe(1);

    expect(fetchImpl).not.toHaveBeenCalled();
    const output = log.mock.calls.join("\n");
    expect(output).toContain(message);
    expect(output).not.toContain("hunter2");
  });

  it("reads only PRODUCTION_APP_ORIGIN for production, with no fallback", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchImpl = deployment();
    const env = { SMOKE_ENVIRONMENT: "production", APP_ORIGIN: ORIGIN };

    await expect(main(env, { fetchImpl })).resolves.toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    const output = log.mock.calls.join("\n");
    expect(output).toContain("## CD smoke verification: production");
    expect(output).toContain(
      "PRODUCTION_APP_ORIGIN is not configured. Add it as a repository secret under " +
        "Settings → Secrets and variables → Actions → Secrets.",
    );

    const target = "https://own.example.test";
    await expect(main({ ...env, PRODUCTION_APP_ORIGIN: target }, { fetchImpl, ...FAST })).resolves.toBe(0);
    expect(fetchImpl.mock.calls.every(([url]) => String(url).startsWith(`${target}/`))).toBe(true);
  });

  it.each([undefined, ""])("reads APP_ORIGIN when SMOKE_ENVIRONMENT is %j", async (environment) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchImpl = deployment();
    const env = {
      SMOKE_ENVIRONMENT: environment,
      APP_ORIGIN: ORIGIN,
      PRODUCTION_APP_ORIGIN: "https://other.example.test",
    };

    await expect(main(env, { fetchImpl, ...FAST })).resolves.toBe(0);
    expect(fetchImpl.mock.calls.every(([url]) => String(url).startsWith(`${ORIGIN}/`))).toBe(true);
  });

  it.each(["staging", "Production", "production ", "hunter2"])(
    "rejects SMOKE_ENVIRONMENT %j before sending any request",
    async (environment) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const fetchImpl = deployment();
      const env = { SMOKE_ENVIRONMENT: environment, APP_ORIGIN: ORIGIN, PRODUCTION_APP_ORIGIN: ORIGIN };

      await expect(main(env, { fetchImpl })).resolves.toBe(1);

      expect(fetchImpl).not.toHaveBeenCalled();
      const output = log.mock.calls.join("\n");
      expect(output).toContain('| Configuration | **FAIL** | SMOKE_ENVIRONMENT must be "production"');
      expect(output).not.toContain("hunter2");
      expect(output).not.toContain(ORIGIN);
    },
  );

  it("runs the checks when started through a symlink", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "homebar-cd-smoke-"));
    const link = path.join(dir, "smoke-link.mjs");
    try {
      await symlink(fileURLToPath(new URL("../../scripts/cd-smoke.mjs", import.meta.url)), link);
      // No origin configured, so it fails before any request; a skipped run would exit 0.
      const run = spawnSync(process.execPath, [link], {
        env: { ...process.env, APP_ORIGIN: "", SMOKE_ENVIRONMENT: "" },
        encoding: "utf8",
      });

      expect(run.status).toBe(1);
      expect(run.stdout).toContain("APP_ORIGIN is not configured");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns a valid origin unchanged", () => {
    expect(parseAppOrigin("https://bar.example.test:8443")).toBe("https://bar.example.test:8443");
  });
});

import { checkDbReadiness } from "@/db";
import { assertLibheifAvailable, getLibheifProbeState } from "@/instrumentation";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  if (getLibheifProbeState() === undefined) {
    // The outcome is cached either way and read back below.
    await assertLibheifAvailable().catch(() => {});
  }

  const postgres = (await checkDbReadiness(2000)).ok ? "ok" : "unavailable";
  const libheif = getLibheifProbeState() === "ok" ? "ok" : "unavailable";
  const healthy = postgres === "ok" && libheif === "ok";

  // Middleware supplies the ID; a direct invocation without it gets a fresh one.
  const forwarded = req.headers.get("x-request-id");
  const requestId =
    forwarded && /^req_[0-9a-f]{32}$/.test(forwarded)
      ? forwarded
      : `req_${crypto.randomUUID().replaceAll("-", "")}`;

  return new Response(
    JSON.stringify({
      status: healthy ? "ok" : "degraded",
      checks: { postgres, libheif },
      serverTime: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    }),
    {
      status: healthy ? 200 : 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "X-Request-Id": requestId,
      },
    },
  );
}

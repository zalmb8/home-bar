// Server Component adapter over authenticateRequest.
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { getEnv } from "@/env";
import { authenticateRequest } from "./auth-middleware";
import type { AuthResult, RoutePolicy } from "./types";

export async function authenticatePage(policy: RoutePolicy): Promise<AuthResult> {
  const requestHeaders = new Headers(await headers());
  // The raw header keeps first-wins duplicate handling; cookies() is the fallback.
  if (!requestHeaders.has("cookie")) {
    const jar = (await cookies()).getAll();
    if (jar.length) requestHeaders.set("cookie", jar.map(({ name, value }) => `${name}=${value}`).join("; "));
  }
  const result = await authenticateRequest(
    new Request(new URL("/", getEnv().APP_ORIGIN), { method: "GET", headers: requestHeaders }),
    policy,
  );

  // A Server Component cannot set cookies during render; the next Route Handler request clears them.
  if (result.ok) return { ok: true, auth: { ...result.auth, setCookieHeaders: [] } };
  if (policy.failureMode === "html_gate_redirect" && result.response.status === 303) redirect("/gate");
  result.response.headers.delete("set-cookie");
  return { ...result, setCookieHeaders: [] };
}

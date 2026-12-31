// The locked gate. Its one catalog read is the gate teaser (ADR-0002, ADR-0003). Only the GateTeaser
// allowlist of at most three drinks reaches the page; no other catalog data is serialized (NFR-001).
import { redirect } from "next/navigation";

import { initialsOf, signInHref } from "@/components/access/format";
import { GateFanShowcase } from "@/components/access/GateFanShowcase";
import { GatePostButton, GateUnlockForm } from "@/components/access/GateUnlockForm";
import type { GateTeaser } from "@/components/catalog/types";
import { buttonClasses, surfaceCardClass, textClass } from "@/components/ui";
import { authenticatePage } from "@/modules/access/page-auth";
import type { RoutePolicy } from "@/modules/access/types";
import { getGateTeaser } from "@/modules/catalog/read-service";

const policy = {
  allowedPrincipals: ["ANONYMOUS", "GUEST_PASS", "BAR_GUEST_AUTH_LOCKED", "BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER"],
  isPromotionRoute: false,
  // "api_json" so the gate never redirects to itself.
  failureMode: "api_json",
} satisfies RoutePolicy;

const AUTH_NOTICES = new Map([
  ["cancelled", "Sign-in was cancelled."],
  ["expired", "Sign-in took too long and expired. Please try again."],
  ["failed", "Sign-in failed. Please try again."],
  ["unavailable", "Google sign-in is unavailable right now. Try again later or enter the House Code."],
]);
const ENTRY_NOTICE =
  "That link or QR code has expired or is no longer valid. Enter the House Code or ask a host for a fresh invite.";

/** The House Code form never waits longer than this on the teaser. */
const TEASER_DEADLINE_MS = 800;
const NO_TEASER: GateTeaser = { mode: "none", cards: [] };

async function teaserWithinDeadline(requestId: string | undefined): Promise<GateTeaser> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<GateTeaser>((resolve) => {
    timer = setTimeout(() => resolve(NO_TEASER), TEASER_DEADLINE_MS);
  });
  const teaser = getGateTeaser(undefined, requestId);
  // A read that loses the race may still fail later.
  teaser.catch(() => {});
  try {
    return await Promise.race([teaser, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function GatePage({ searchParams }: { searchParams: SearchParams }) {
  const result = await authenticatePage(policy);
  const auth = result.ok ? result.auth : null;
  if (auth && auth.principalType !== "ANONYMOUS" && auth.principalType !== "BAR_GUEST_AUTH_LOCKED") redirect("/");

  const params = await searchParams;
  const notices = [
    params.error === "entry_invalid" ? ENTRY_NOTICE : null,
    typeof params.authError === "string" ? (AUTH_NOTICES.get(params.authError) ?? null) : null,
  ].filter((notice) => notice !== null);
  // Only an active paired display is refused by scope; an unhealthy one gets the normal gate.
  const pairedDisplay = !result.ok && result.code === "FORBIDDEN_SCOPE";
  const lockedName = auth?.principalType === "BAR_GUEST_AUTH_LOCKED" ? auth.displayName : null;
  const teaser = pairedDisplay ? NO_TEASER : await teaserWithinDeadline(auth?.requestId);

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-4 px-4 py-8 text-center">
      {teaser.mode !== "none" && <GateFanShowcase teaser={teaser} />}
      <h1 className={textClass.title}>Home Bar — Private Access</h1>
      {notices.map((notice) => (
        <p key={notice} role="status" className="rounded-xl border border-warn-border bg-warn-tint p-3 text-sm">
          {notice}
        </p>
      ))}
      {pairedDisplay ? (
        <section className={`${surfaceCardClass} space-y-3`}>
          <p>This browser is a paired display.</p>
          {/* A full navigation: Promotion Mode is its own page and is not prefetched from here. */}
          <a href="/promotion" className="inline-flex min-h-[44px] items-center justify-center underline">
            Return to Promotion
          </a>
          <div>
            <GatePostButton path="/api/v1/promotion/displays/local-unpair" label="Unpair This Browser" />
          </div>
        </section>
      ) : (
        <>
          {lockedName !== null && (
            <section className="space-y-2">
              <span
                aria-hidden="true"
                className="mx-auto flex size-12 items-center justify-center rounded-full bg-surface-raised font-semibold"
              >
                {initialsOf(lockedName)}
              </span>
              <p className="break-words">
                Signed in as {lockedName}. Enter the House Code to browse or review.
              </p>
              <GatePostButton path="/api/v1/auth/logout" label="Sign out" />
            </section>
          )}
          <GateUnlockForm />
          <hr className="border-border-subtle" />
          <section>
            <p className="mb-2 text-sm text-ink-muted">Household Co-Host?</p>
            <a
              href={signInHref("/")}
              className={buttonClasses()}
            >
              Sign in with Google
            </a>
          </section>
        </>
      )}
    </main>
  );
}

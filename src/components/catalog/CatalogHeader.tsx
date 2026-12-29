import Link from "next/link";

import { signInHref } from "@/components/access/format";
import { PAGE_CONTAINER } from "@/components/ui/frame";
import type { AuthContext } from "@/modules/access/types";

import { GuestSignOut, ReviewDraftOwnerSweep } from "./CatalogSession";
import { textLink } from "./styles";

/** Brand plus what fits the caller: one link, or a Guest's name and Sign out. `returnTo` is the current path. */
export function CatalogHeader({ auth, returnTo }: { auth: AuthContext; returnTo: string }) {
  return (
    <header className="border-b border-border-subtle py-1">
      <div className={`${PAGE_CONTAINER} flex min-h-[44px] flex-wrap items-center justify-between gap-x-2`}>
        <Link href="/" prefetch={false} className="inline-flex min-h-[44px] shrink-0 items-center text-lg font-semibold">
          Home Bar
        </Link>
        {auth.principalType === "COHOST_BROWSER" ? (
          <Link href="/admin/access" prefetch={false} className={textLink}>
            Host tools
          </Link>
        ) : auth.principalType === "GUEST_PASS" ? (
          // A full navigation: the sign-in route redirects to Google.
          <a href={signInHref(returnTo)} className={textLink}>
            Sign in with Google
          </a>
        ) : (
          <GuestSignOut displayName={auth.displayName} returnTo={returnTo} />
        )}
      </div>
      {/* Not for a Guest Pass: a draft must survive until its author signs in again (#238). */}
      {auth.userProfileId !== null && <ReviewDraftOwnerSweep userId={auth.userProfileId} />}
    </header>
  );
}

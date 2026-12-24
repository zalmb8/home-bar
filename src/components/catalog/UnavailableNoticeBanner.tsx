import Link from "next/link";

import { noticeClass, textLink } from "./styles";

export function UnavailableNoticeBanner({ dismissHref }: { dismissHref: string }) {
  return (
    <div role="status" className={`${noticeClass} flex items-start justify-between gap-2`}>
      <p className="min-w-0 self-center">
        That cocktail is no longer available. Here is what we can make tonight.
      </p>
      <Link href={dismissHref} replace scroll={false} prefetch={false} className={textLink}>
        Dismiss
      </Link>
    </div>
  );
}

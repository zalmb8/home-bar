import Link from "next/link";

import { buttonClasses } from "@/components/ui";

import { noticeClass } from "./styles";

export function UnavailableNoticeBanner({ dismissHref }: { dismissHref: string }) {
  return (
    <div role="status" className={`${noticeClass} flex items-start justify-between gap-2`}>
      <p className="min-w-0 self-center">
        That drink is no longer available. Here is what&apos;s ready to make tonight.
      </p>
      <Link href={dismissHref} replace scroll={false} prefetch={false} className={buttonClasses({ variant: "ghost" })}>
        Dismiss
      </Link>
    </div>
  );
}

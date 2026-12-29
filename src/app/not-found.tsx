// The 404 screen. It is static and holds no household data: anyone can reach it.
import Link from "next/link";

import { buttonClasses } from "@/components/ui/Button";
import { PAGE_CONTAINER, textClass } from "@/components/ui/frame";

export default function NotFound() {
  return (
    <main className={`${PAGE_CONTAINER} flex min-h-dvh flex-col items-center justify-center gap-4 py-8 text-center`}>
      <h1 className={textClass.title}>Page not found</h1>
      <p className={`${textClass.body} text-ink-muted`}>This page doesn’t exist or has moved.</p>
      <Link href="/" prefetch={false} className={buttonClasses({ variant: "primary" })}>
        Back to Home Bar
      </Link>
    </main>
  );
}

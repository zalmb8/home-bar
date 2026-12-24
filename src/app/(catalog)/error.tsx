"use client";

import { useRouter } from "next/navigation";
import { startTransition } from "react";

import { buttonPrimary } from "@/components/access/ui";

// The error is deliberately not rendered: it could name a query or a host (NFR-001).
export default function CatalogError({ reset }: { reset: () => void }) {
  const router = useRouter();
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col items-center justify-center gap-4 px-4 text-center">
      <p role="alert">Catalog temporarily unavailable</p>
      <button
        type="button"
        className={buttonPrimary}
        onClick={() =>
          startTransition(() => {
            router.refresh();
            reset();
          })
        }
      >
        Retry
      </button>
    </main>
  );
}

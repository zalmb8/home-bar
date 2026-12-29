"use client";

import { useRouter } from "next/navigation";
import { startTransition } from "react";

import { AlertTriangleIcon, Button } from "@/components/ui";

// The error is deliberately not rendered: it could name a query or a host (NFR-001).
export default function CatalogError({ reset }: { reset: () => void }) {
  const router = useRouter();
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col items-center justify-center gap-4 px-4 text-center">
      <AlertTriangleIcon className="text-4xl text-accent-2" />
      <p role="alert">Catalog temporarily unavailable</p>
      <Button
        variant="primary"
        onClick={() =>
          startTransition(() => {
            router.refresh();
            reset();
          })
        }
      >
        Retry
      </Button>
    </main>
  );
}

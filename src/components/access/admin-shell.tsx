import type { ReactNode } from "react";

import { AppHeader } from "@/components/shell/AppHeader";

export function AdminShell({ title, ready, children }: { title: string; ready: boolean; children?: ReactNode }) {
  return (
    <>
      <AppHeader />
      <main className="mx-auto w-full max-w-3xl md:max-w-5xl space-y-4 px-4 py-4">
        <h1 className="text-2xl font-semibold">{title}</h1>
        {ready ? children : <p role="alert">The service is temporarily unavailable. Please try again shortly.</p>}
      </main>
    </>
  );
}

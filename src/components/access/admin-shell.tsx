import type { ReactNode } from "react";

import { AppHeader } from "@/components/shell/AppHeader";
import { PAGE_CONTAINER, textClass } from "@/components/ui/frame";

export function AdminShell({ title, ready, children }: { title: string; ready: boolean; children?: ReactNode }) {
  return (
    <>
      <AppHeader />
      <main className={`${PAGE_CONTAINER} space-y-4 py-4`}>
        <h1 className={textClass.title}>{title}</h1>
        {ready ? children : <p role="alert">The service is temporarily unavailable. Please try again shortly.</p>}
      </main>
    </>
  );
}

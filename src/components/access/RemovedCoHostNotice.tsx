import { buttonClasses } from "@/components/ui";

/** Replaces the admin forms once the role is confirmed removed, so nothing can write a draft back. */
export function RemovedCoHostNotice() {
  return (
    <div role="alert" className="rounded-xl border border-danger-border bg-danger/12 p-4">
      <p>This account is no longer a Household Co-Host. Unsaved drafts were cleared.</p>
      {/* A full navigation, so the server decides afresh what this account may see. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a className={`${buttonClasses()} mt-2`} href="/">
        Go to the catalog
      </a>
    </div>
  );
}

"use client";

import { Button, errorTextClass } from "@/components/ui";

import type { ShownIssue } from "./recipe-helpers";

/** Stays at the bottom of the screen: what is wrong, where things stand, and Save. */
export function RecipeSaveBar({
  formId,
  status,
  error,
  issues,
  busy,
  onJump,
}: {
  formId: string;
  status: string;
  error: string | null;
  issues: ShownIssue[];
  busy: boolean;
  onJump: (target: string) => void;
}) {
  // One chip per control, however many things are wrong with it.
  const targets = issues.filter((issue, at) => issues.findIndex((other) => other.target === issue.target) === at);
  return (
    <div data-hide-host-tabbar className="sticky bottom-0 z-10 -mx-4 space-y-2 border-t border-border-subtle bg-bg px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      {targets.length > 0 && (
        <nav aria-label="Fields to fix" className="flex max-h-28 flex-wrap gap-2 overflow-y-auto p-1">
          {targets.map((issue) => (
            <Button key={issue.target} variant="danger" size="sm" onClick={() => onJump(issue.target)}>
              {issue.label}
            </Button>
          ))}
        </nav>
      )}
      {error && (
        <p role="alert" className={errorTextClass}>
          {error}
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        <p
          role="status"
          className={`min-w-0 text-sm ${targets.length ? "text-danger" : "text-ink-muted"}`}
        >
          {targets.length
            ? `${targets.length} ${targets.length === 1 ? "field needs" : "fields need"} attention`
            : status}
        </p>
        <Button type="submit" form={formId} variant="primary" className="shrink-0" disabled={busy}>
          {busy ? "Saving…" : "Save cocktail"}
        </Button>
      </div>
    </div>
  );
}

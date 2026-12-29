import { Button, formatGuestDate } from "@/components/ui";

export function ReviewDraftBanner({
  savedAt,
  stale,
  busy,
  onDiscard,
}: {
  savedAt?: string;
  stale: boolean;
  busy: boolean;
  onDiscard: () => void;
}) {
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${stale ? "border-warn-border bg-warn-tint" : "border-border-control"}`}
    >
      <p className="min-w-0 text-sm text-ink-muted">
        {/* Only rendered for a draft read after mount, so local time cannot mismatch the server's. */}
        Restored unsaved draft{savedAt && ` from ${formatGuestDate(savedAt, new Date())}`}
      </p>
      <Button disabled={busy} onClick={onDiscard}>
        Discard draft
      </Button>
      {stale && (
        <p role="alert" className="w-full text-sm text-accent-2">
          Your saved Review changed after this draft was started. Saving will overwrite the newer Review; choose Discard
          draft to load the current one.
        </p>
      )}
    </div>
  );
}

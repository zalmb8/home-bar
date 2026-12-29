import { buttonSecondary } from "@/components/access/ui";

// Only rendered for a draft read after mount, so the local time format cannot mismatch the server's.
const formatTime = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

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
      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${stale ? "border-amber-500" : "border-neutral-600"}`}
    >
      <p className="min-w-0 text-sm text-neutral-300">
        Restored unsaved draft{savedAt && ` from ${formatTime(savedAt)}`}
      </p>
      <button type="button" className={buttonSecondary} disabled={busy} onClick={onDiscard}>
        Discard draft
      </button>
      {stale && (
        <p role="alert" className="w-full text-sm text-amber-300">
          Your saved Review changed after this draft was started. Saving will overwrite the newer Review; choose Discard
          draft to load the current one.
        </p>
      )}
    </div>
  );
}

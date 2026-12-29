"use client";

import { useEffect, useState } from "react";

import { countPhrase } from "@/components/access/format";
import { buttonDanger, buttonSecondary, errorClass, Modal } from "@/components/access/ui";
import type { CocktailDetail } from "@/modules/catalog/read-service";

import { describe } from "./api";
import type { Call } from "./shared";

/** What goes with the Cocktail; empty when nothing does. */
function alsoRemoved({ reviews, photos }: Counts): string {
  const removed = [
    reviews > 0 && `${countPhrase([reviews, "review"])} (including any hidden reviews)`,
    countPhrase([photos, "photo"]),
  ].filter(Boolean);
  return removed.length ? ` This will also permanently remove ${removed.join(" and ")}.` : "";
}

interface Counts {
  reviews: number;
  photos: number;
}

export function DeleteCocktailDialog({
  cocktail,
  call,
  onClose,
  onDeleted,
}: {
  cocktail: { id: string; name: string };
  call: Call;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [counts, setCounts] = useState<Counts | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Counted when the dialog opens, never from the list: the server refuses a stale review count.
  useEffect(() => {
    let stale = false;
    void call<CocktailDetail>(`/api/v1/cocktails/${cocktail.id}`).then((result) => {
      if (stale) return;
      if (!result.ok) return setError(describe(result));
      setCounts({ reviews: result.data.totalReviewCount ?? 0, photos: result.data.photos.length });
    });
    return () => {
      stale = true;
    };
  }, [call, cocktail.id]);

  async function confirm() {
    if (!counts) return;
    setBusy(true);
    setError(null);
    const query = `${counts.reviews >= 1 ? "confirmDeleteReviews=true&" : ""}expectedReviewCount=${counts.reviews}`;
    const result = await call(`/api/v1/cocktails/${cocktail.id}?${query}`, "DELETE");
    if (result.ok || result.status === 404) return onDeleted();
    setBusy(false);
    if (result.code === "CONFIRMATION_REQUIRED") {
      setCounts({
        reviews: result.details.reviewCount ?? counts.reviews,
        photos: result.details.photoCount ?? counts.photos,
      });
      return setChanged(true);
    }
    setError(describe(result));
  }

  return (
    <Modal title={`Delete ${cocktail.name}?`} onDismiss={onClose} dismissable={!busy}>
      {counts ? (
        <p className="break-words">
          Permanently delete {cocktail.name}?{alsoRemoved(counts)}
        </p>
      ) : (
        !error && <p>Checking reviews and photos…</p>
      )}
      {changed && counts && (
        <p role="alert" className="rounded-lg border-2 border-red-500 bg-red-950 p-3 font-medium">
          New review activity detected!{counts.reviews > 0 && ` Updated count: ${countPhrase([counts.reviews, "review"])}.`}{" "}
          Confirm again to permanently delete.
        </p>
      )}
      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={buttonSecondary} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={buttonDanger} disabled={busy || !counts} onClick={confirm}>
          Delete permanently
        </button>
      </div>
    </Modal>
  );
}

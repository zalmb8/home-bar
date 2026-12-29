"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { useHydrated } from "@/components/access/ui";
import { describe, request, type Failure } from "@/components/catalog/admin/api";
import { clearDraft, type DraftMeta } from "@/components/catalog/admin/draft-storage";
import { textLink } from "@/components/catalog/styles";
import { Button, errorTextClass, inputFieldClass, StarIcon, surfaceCardClass, textClass } from "@/components/ui";
import type { AggregateRating, ViewerReview } from "@/modules/reviews/projections";

import {
  isStaleReviewDraft,
  keepReviewDraft,
  readReviewDraft,
  readReviewDraftMeta,
  reviewDraftKey,
  type ReviewDraft,
} from "./review-draft";
import { ReviewDraftBanner } from "./ReviewDraftBanner";
import { countCodePoints, MAX_COMMENT, normalizeText, RATINGS } from "./text";

type FieldErrors = { rating?: string; comment?: string };

/** The Guest Pass itself is gone, or no credential is left at all. */
export const lostAccess = ({ status, code }: Failure) =>
  (status === 401 && code !== "GOOGLE_AUTH_REQUIRED") || (status === 403 && code === "FORBIDDEN_SCOPE");

function RatingPicker({
  value,
  onChange,
  disabled,
  describedBy,
}: {
  value: number | null;
  onChange: (rating: number) => void;
  disabled: boolean;
  describedBy?: string;
}) {
  const options = useRef<(HTMLButtonElement | null)[]>([]);
  const selected = value === null ? -1 : RATINGS.findIndex((rating) => rating === value);

  function onKeyDown(event: KeyboardEvent, index: number) {
    const last = RATINGS.length - 1;
    const next = {
      ArrowRight: index === last ? 0 : index + 1,
      ArrowDown: index === last ? 0 : index + 1,
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowUp: index === 0 ? last : index - 1,
      Home: 0,
      End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onChange(RATINGS[next]!);
    options.current[next]?.focus();
  }

  return (
    <div role="radiogroup" aria-label="Rating" aria-describedby={describedBy} className="grid max-w-md grid-cols-5 gap-1">
      {RATINGS.map((rating, index) => (
        <button
          key={rating}
          ref={(element) => {
            options.current[index] = element;
          }}
          type="button"
          role="radio"
          aria-checked={index === selected}
          aria-label={`${rating.toFixed(1)} out of 5 stars`}
          tabIndex={index === Math.max(selected, 0) ? 0 : -1}
          disabled={disabled}
          onClick={() => onChange(rating)}
          onKeyDown={(event) => onKeyDown(event, index)}
          className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-lg border text-sm tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50 ${
            index === selected
              ? "border-accent bg-accent/15 font-semibold text-ink"
              : "border-border-control font-medium text-ink hover:bg-surface-raised"
          }`}
        >
          {rating.toFixed(1)}
          <StarIcon className={index === selected ? "text-accent-2" : "text-ink-muted"} />
        </button>
      ))}
    </div>
  );
}

export function ReviewForm({
  cocktailId,
  viewerUserId,
  viewerReview,
  onSaved,
  onDeleted,
  onSignedOut,
}: {
  cocktailId: string;
  /** Drafts are read and written only as this account. */
  viewerUserId: string;
  viewerReview: ViewerReview | null;
  onSaved: (review: ViewerReview, aggregate: AggregateRating) => void;
  /** `aggregate` is null when the Review was already gone. */
  onDeleted: (aggregate: AggregateRating | null) => void;
  onSignedOut: () => void;
}) {
  const hydrated = useHydrated();
  const [rating, setRating] = useState<number | null>(viewerReview?.rating ?? null);
  const [comment, setComment] = useState(viewerReview?.comment ?? "");
  const [pending, setPending] = useState<"save" | "delete" | null>(null);
  const busy = pending !== null;
  const [confirming, setConfirming] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [restored, setRestored] = useState<DraftMeta | null>(null);
  const draftKey = reviewDraftKey(cocktailId);
  const saved: ReviewDraft = { rating: viewerReview?.rating ?? null, comment: viewerReview?.comment ?? "" };
  const path = `/api/v1/cocktails/${cocktailId}/reviews/me`;
  const count = countCodePoints(comment);
  const tooLong = count > MAX_COMMENT;
  const commentError = errors.comment ?? (tooLong ? `Shorten your comment to ${MAX_COMMENT} characters.` : undefined);
  const disabled = !hydrated || busy;

  // Read after mount, never during render: the server has no storage, so hydration would not match.
  // Only edits write a draft, so nothing here can put one back after sign-out has swept it.
  useEffect(() => {
    const draft = readReviewDraft(draftKey, viewerUserId);
    if (!draft) return;
    if (draft.rating === saved.rating && normalizeText(draft.comment) === saved.comment) return clearDraft(draftKey);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- stored drafts can only be read after hydration
    setRating(draft.rating);
    setComment(draft.comment);
    setRestored(readReviewDraftMeta(draftKey));
    // Once per Cocktail: a later `viewerReview` must not bring a draft back over what is on screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  function forgetDraft() {
    clearDraft(draftKey);
    setRestored(null);
  }

  function keep(next: ReviewDraft) {
    // Back to the saved Review: there is no draft left to announce.
    if (!keepReviewDraft(draftKey, next, saved, viewerUserId, viewerReview?.updatedAt)) setRestored(null);
  }

  function discard() {
    if (busy) return;
    forgetDraft();
    setRating(saved.rating);
    setComment(saved.comment);
    setErrors({});
    setError(null);
    setStatus(null);
  }

  function start(action: "save" | "delete") {
    setPending(action);
    setError(null);
    setStatus(null);
    setErrors({});
  }

  function fail(result: Failure) {
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full document load drops client state after sign-in changes
    if (lostAccess(result)) return location.assign("/gate");
    if (result.code === "GOOGLE_AUTH_REQUIRED") return onSignedOut();
    if (result.code === "NOT_FOUND") return setUnavailable(true);
    const fields = result.details.fields ?? [];
    const messageFor = (name: string) => fields.find((field) => field.field === name)?.message;
    const next = { rating: messageFor("rating"), comment: messageFor("comment") };
    if (next.rating || next.comment) return setErrors(next);
    setError(describe(result));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (rating === null) return setErrors({ rating: "Choose a star rating." });
    if (tooLong) return;
    start("save");
    const result = await request<{ review: ViewerReview; aggregate: AggregateRating }>(path, "PUT", {
      rating,
      comment: normalizeText(comment) === "" ? null : comment,
    });
    setPending(null);
    if (!result.ok) return fail(result);
    forgetDraft();
    setComment(result.data.review.comment ?? "");
    setStatus("Review saved.");
    onSaved(result.data.review, result.data.aggregate);
  }

  async function remove() {
    start("delete");
    const result = await request<{ aggregate: AggregateRating }>(path, "DELETE");
    setPending(null);
    setConfirming(false);
    // A 404 here is usually a Review already deleted elsewhere; the reload tells the two apart.
    if (!result.ok && result.code !== "NOT_FOUND") return fail(result);
    forgetDraft();
    setRating(null);
    setComment("");
    setStatus("Review deleted.");
    onDeleted(result.ok ? result.data.aggregate : null);
  }

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label="Your Review"
      className={`${surfaceCardClass} space-y-3`}
    >
      <h3 className={textClass.heading}>{viewerReview ? "Edit your Review" : "Rate this Cocktail"}</h3>
      {unavailable && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warn-tint p-3 text-sm">
          <p>This Cocktail is no longer available.</p>
          <Link href="/" prefetch={false} className={textLink}>
            Back to the catalog
          </Link>
        </div>
      )}
      {restored && (
        <ReviewDraftBanner
          savedAt={restored.savedAt}
          stale={isStaleReviewDraft(restored.baseUpdatedAt, viewerReview?.updatedAt)}
          busy={busy}
          onDiscard={discard}
        />
      )}
      <div className="space-y-2">
        <RatingPicker
          value={rating}
          disabled={disabled}
          describedBy="rating-readout"
          onChange={(next) => {
            setRating(next);
            keep({ rating: next, comment });
            setErrors((current) => ({ ...current, rating: undefined }));
            setStatus(null);
          }}
        />
        <p id="rating-readout" className="text-sm text-ink-muted tabular-nums">
          {rating === null ? "No rating selected" : `${rating.toFixed(1)} out of 5 stars`}
        </p>
        {errors.rating && (
          <p role="alert" className={errorTextClass}>
            {errors.rating}
          </p>
        )}
      </div>
      <div className="space-y-1">
        <label htmlFor="review-comment" className="block text-sm text-ink-muted">
          Comment (optional)
        </label>
        <textarea
          id="review-comment"
          rows={4}
          value={comment}
          disabled={disabled}
          aria-invalid={commentError !== undefined}
          aria-describedby="review-count"
          onChange={(event) => {
            setComment(event.target.value);
            keep({ rating, comment: event.target.value });
            setErrors((current) => ({ ...current, comment: undefined }));
            setStatus(null);
          }}
          className={`${inputFieldClass} ${commentError ? "border-danger!" : ""}`}
        />
        <p id="review-count" className={`text-right text-sm tabular-nums ${tooLong ? "font-semibold text-danger" : "text-ink-muted"}`}>
          {count} / {MAX_COMMENT}
        </p>
        {commentError && (
          <p role="alert" className={errorTextClass}>
            {commentError}
          </p>
        )}
      </div>
      <p className="border-t border-border-subtle pt-3 text-sm text-ink-muted">
        Comments rated 4.0 stars or higher may be displayed with your Google display name and profile photo on the
        bar&apos;s room-visible Promotion Mode screen. Household Co-Hosts may hide any Review.
      </p>
      {error && (
        <p role="alert" className={errorTextClass}>
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          disabled={disabled || tooLong}
          pending={pending === "save"}
        >
          {viewerReview ? "Update Review" : "Submit Review"}
        </Button>
        {viewerReview && !confirming && (
          <Button variant="danger" disabled={disabled} onClick={() => setConfirming(true)}>
            Delete My Review
          </Button>
        )}
      </div>
      {viewerReview && confirming && (
        <div role="group" aria-label="Confirm deletion" className="space-y-2 border-t border-danger-border pt-3">
          <p className="text-sm">Delete your rating and comment for this Cocktail?</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" disabled={disabled} pending={pending === "delete"} onClick={remove}>
              Yes, delete
            </Button>
            <Button disabled={disabled} onClick={() => setConfirming(false)}>
              Keep Review
            </Button>
          </div>
        </div>
      )}
      <p role="status" className="text-sm text-ready empty:hidden">
        {status}
      </p>
    </form>
  );
}

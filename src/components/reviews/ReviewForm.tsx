"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { buttonDanger, buttonPrimary, buttonSecondary, errorClass, inputClass, useHydrated } from "@/components/access/ui";
import { describe, request, type Failure } from "@/components/catalog/admin/api";
import { clearDraft, type DraftMeta } from "@/components/catalog/admin/draft-storage";
import { noticeClass, textLink } from "@/components/catalog/styles";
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
          className={`min-h-[44px] min-w-[44px] rounded-lg border text-sm font-medium disabled:opacity-50 ${
            index === selected
              ? "border-amber-400 bg-amber-400 text-neutral-950"
              : "border-neutral-600 text-neutral-100"
          }`}
        >
          {rating.toFixed(1)}
          <span aria-hidden="true"> ★</span>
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
  const [busy, setBusy] = useState(false);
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

  function start() {
    setBusy(true);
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
    start();
    const result = await request<{ review: ViewerReview; aggregate: AggregateRating }>(path, "PUT", {
      rating,
      comment: normalizeText(comment) === "" ? null : comment,
    });
    setBusy(false);
    if (!result.ok) return fail(result);
    forgetDraft();
    setComment(result.data.review.comment ?? "");
    setStatus("Review saved.");
    onSaved(result.data.review, result.data.aggregate);
  }

  async function remove() {
    start();
    const result = await request<{ aggregate: AggregateRating }>(path, "DELETE");
    setBusy(false);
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
      className="space-y-3 rounded-xl border border-neutral-800 bg-neutral-900/60 p-3 md:p-4"
    >
      <h3 className="font-semibold">{viewerReview ? "Edit your Review" : "Rate this Cocktail"}</h3>
      {unavailable && (
        <div role="alert" className={`${noticeClass} flex flex-wrap items-center justify-between gap-2`}>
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
        <p id="rating-readout" className="text-sm text-neutral-300">
          {rating === null ? "No rating selected" : `${rating.toFixed(1)} out of 5 stars`}
        </p>
        {errors.rating && (
          <p role="alert" className={errorClass}>
            {errors.rating}
          </p>
        )}
      </div>
      <div className="space-y-1">
        <label htmlFor="review-comment" className="block text-sm text-neutral-300">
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
          className={`${inputClass} ${commentError ? "border-red-500" : ""}`}
        />
        <p id="review-count" className={`text-right text-sm ${tooLong ? "font-semibold text-red-300" : "text-neutral-400"}`}>
          {count} / {MAX_COMMENT}
        </p>
        {commentError && (
          <p role="alert" className={errorClass}>
            {commentError}
          </p>
        )}
      </div>
      <p className="rounded-lg border border-neutral-700 p-3 text-sm text-neutral-300">
        Comments rated 4.0 stars or higher may be displayed with your Google display name and profile photo on the
        bar&apos;s room-visible Promotion Mode screen. Household Co-Hosts may hide any Review.
      </p>
      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={buttonPrimary} disabled={disabled || tooLong}>
          {viewerReview ? "Update Review" : "Submit Review"}
        </button>
        {viewerReview && !confirming && (
          <button type="button" className={buttonDanger} disabled={disabled} onClick={() => setConfirming(true)}>
            Delete My Review
          </button>
        )}
      </div>
      {viewerReview && confirming && (
        <div role="group" aria-label="Confirm deletion" className="space-y-2 rounded-lg border border-red-500 p-3">
          <p className="text-sm">Delete your rating and comment for this Cocktail?</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonDanger} disabled={disabled} onClick={remove}>
              Yes, delete
            </button>
            <button type="button" className={buttonSecondary} disabled={disabled} onClick={() => setConfirming(false)}>
              Keep Review
            </button>
          </div>
        </div>
      )}
      <p role="status" className="text-sm text-emerald-300 empty:hidden">
        {status}
      </p>
    </form>
  );
}

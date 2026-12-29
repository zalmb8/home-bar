"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { signInHref } from "@/components/access/format";
import { buttonPrimary, buttonSecondary, errorClass, inputClass, LocalTime, useHydrated } from "@/components/access/ui";
import { describe, request } from "@/components/catalog/admin/api";
import { formatRating } from "@/components/catalog/CocktailCard";
import { noticeClass } from "@/components/catalog/styles";
import type {
  AggregateRating,
  ListVisibleReviewsOptions,
  ViewerReview,
  VisibleReviewItem,
  VisibleReviewsPage,
} from "@/modules/reviews/projections";

import { lostAccess, ReviewForm } from "./ReviewForm";
import { ReviewerAvatar } from "./ReviewerAvatar";

type Sort = ListVisibleReviewsOptions["sort"];

const PAGE_SIZE = 50;
const SORTS: [Sort, string][] = [
  ["-updatedAt", "Newest"],
  ["updatedAt", "Oldest"],
  ["-rating", "Highest Rated"],
  ["rating", "Lowest Rated"],
];

function ReviewCard({ review }: { review: VisibleReviewItem }) {
  return (
    <li className="space-y-2 rounded-xl border border-neutral-800 bg-neutral-900/60 p-3">
      <div className="flex items-center gap-3">
        <ReviewerAvatar avatarUrl={review.author.avatarUrl} displayName={review.author.displayName} />
        <div className="min-w-0">
          <p className="font-medium wrap-anywhere">
            <bdi>{review.author.displayName}</bdi>
          </p>
          <p className="text-sm text-neutral-400">
            <span className="text-amber-300">{review.rating.toFixed(1)} ★</span> ·{" "}
            <LocalTime iso={review.updatedAt} />
          </p>
        </div>
      </div>
      {review.comment && (
        <p className="whitespace-pre-wrap wrap-anywhere">
          <bdi>{review.comment}</bdi>
        </p>
      )}
    </li>
  );
}

export function CocktailReviewsSection({
  initialReviewsPage,
  viewerMode,
  viewerUserId,
}: {
  initialReviewsPage: VisibleReviewsPage;
  viewerMode: "guest_pass" | "authenticated";
  /** Non-null whenever `viewerMode` is "authenticated". */
  viewerUserId: string | null;
}) {
  const { cocktailId } = initialReviewsPage;
  const router = useRouter();
  const hydrated = useHydrated();
  const [aggregate, setAggregate] = useState<AggregateRating>(initialReviewsPage.aggregate);
  const [viewerReview, setViewerReview] = useState<ViewerReview | null>(initialReviewsPage.viewerReview);
  const [items, setItems] = useState(initialReviewsPage.items);
  const [hasMore, setHasMore] = useState(initialReviewsPage.pagination.hasMore);
  const [sort, setSort] = useState<Sort>("-updatedAt");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const latest = useRef(0);

  // `viewerReview` is deliberately not taken from a list read: a stale sign-in reads as none.
  async function load(nextSort: Sort, offset: number) {
    const sequence = ++latest.current;
    setLoading(true);
    setError(null);
    const result = await request<VisibleReviewsPage>(
      `/api/v1/cocktails/${cocktailId}/reviews?limit=${PAGE_SIZE}&offset=${offset}&sort=${nextSort}`,
    );
    if (sequence !== latest.current) return;
    setLoading(false);
    if (!result.ok) {
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full document load drops client state after sign-in changes
      if (lostAccess(result)) return location.assign("/gate");
      if (result.code === "NOT_FOUND") return setUnavailable(true);
      return setError(describe(result));
    }
    const page = result.data;
    setSort(nextSort);
    setAggregate(page.aggregate);
    setHasMore(page.pagination.hasMore);
    setItems((current) => {
      if (offset === 0) return page.items;
      // A Review edited between pages can move and be served twice.
      const seen = new Set(current.map((item) => item.id));
      return [...current, ...page.items.filter((item) => !seen.has(item.id))];
    });
  }

  /** Reloads the list and re-renders the page, whose header shows the same Aggregate Rating. */
  function changed(review: ViewerReview | null, next: AggregateRating | null) {
    setViewerReview(review);
    if (next) setAggregate(next);
    void load(sort, 0);
    router.refresh();
  }

  const signIn = (
    // A full navigation: the sign-in route redirects to Google.
    <a className={buttonPrimary} href={signInHref(`/cocktails/${cocktailId}`)}>
      Sign in with Google to rate &amp; review
    </a>
  );

  return (
    <section aria-label="Reviews" data-slot="cocktail-reviews" className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold">Reviews</h2>
        <p data-testid="aggregate-rating" className="text-amber-300">
          {formatRating(aggregate)}
        </p>
      </div>
      {unavailable && (
        <p role="alert" className={noticeClass}>
          This Cocktail is no longer available.{" "}
          {/* A full navigation, so the server decides afresh what this viewer may see. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/" className="inline-flex min-h-[44px] items-center underline">
            Back to the catalog
          </a>
        </p>
      )}
      {signedOut ? (
        <div role="alert" className={`${noticeClass} space-y-2`}>
          <p>Your Google sign-in expired — sign in again to save your Review</p>
          {signIn}
        </div>
      ) : viewerMode === "guest_pass" || viewerUserId === null ? (
        signIn
      ) : (
        <ReviewForm
          cocktailId={cocktailId}
          viewerUserId={viewerUserId}
          viewerReview={viewerReview}
          onSaved={changed}
          onDeleted={(next) => changed(null, next)}
          onSignedOut={() => setSignedOut(true)}
        />
      )}
      {(items.length > 0 || aggregate.reviewCount > 0) && (
        <label className="flex items-center gap-2 text-sm text-neutral-300">
          Sort
          <select
            value={sort}
            disabled={!hydrated || loading}
            onChange={(event) => void load(event.target.value as Sort, 0)}
            className={`${inputClass} max-w-56`}
          >
            {SORTS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
      <ul aria-label="Reviews list" className="space-y-2">
        {items.map((review) => (
          <ReviewCard key={review.id} review={review} />
        ))}
      </ul>
      {hasMore && (
        <button
          type="button"
          className={`${buttonSecondary} w-full md:w-auto`}
          disabled={!hydrated || loading}
          onClick={() => void load(sort, items.length)}
        >
          Load more
        </button>
      )}
    </section>
  );
}

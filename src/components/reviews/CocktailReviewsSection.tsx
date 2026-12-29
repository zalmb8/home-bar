"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { signInHref } from "@/components/access/format";
import { useHydrated } from "@/components/access/ui";
import { describe, request } from "@/components/catalog/admin/api";
import { RatingSummary, StarRating } from "@/components/catalog/CocktailCard";
import { noticeClass } from "@/components/catalog/styles";
import {
  Button,
  buttonClasses,
  errorTextClass,
  formatGuestDate,
  inputFieldClass,
  surfaceCardClass,
  textClass,
} from "@/components/ui";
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
  const hydrated = useHydrated();
  return (
    <li className={`${surfaceCardClass} space-y-2`}>
      <div className="flex items-center gap-3">
        <ReviewerAvatar avatarUrl={review.author.avatarUrl} displayName={review.author.displayName} />
        <div className="min-w-0">
          <p className="font-medium wrap-anywhere">
            <bdi>{review.author.displayName}</bdi>
          </p>
          <p className="text-sm text-ink-muted">
            <span className="text-accent-2">
              <StarRating value={review.rating} />
            </span>{" "}
            ·{" "}
            <time dateTime={review.updatedAt}>
              {/* The server and the first client render show the UTC date; relative time follows. */}
              {formatGuestDate(review.updatedAt, hydrated ? new Date() : undefined)}
            </time>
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
    <a className={buttonClasses({ variant: "primary" })} href={signInHref(`/cocktails/${cocktailId}`)}>
      Sign in with Google to rate &amp; review
    </a>
  );

  return (
    <section aria-label="Reviews" data-slot="cocktail-reviews" className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={textClass.heading}>Reviews</h2>
        <p data-testid="aggregate-rating" className="text-accent-2">
          <RatingSummary rating={aggregate} />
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
        <label className="flex items-center gap-2 text-sm text-ink-muted">
          Sort
          <select
            value={sort}
            disabled={!hydrated || loading}
            onChange={(event) => void load(event.target.value as Sort, 0)}
            className={`${inputFieldClass} max-w-56`}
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
        <p role="alert" className={errorTextClass}>
          {error}
        </p>
      )}
      <ul aria-label="Reviews list" className="space-y-2">
        {items.map((review) => (
          <ReviewCard key={review.id} review={review} />
        ))}
      </ul>
      {hasMore && (
        <Button
          className="w-full md:w-auto"
          disabled={!hydrated}
          pending={loading}
          onClick={() => void load(sort, items.length)}
        >
          Load more
        </Button>
      )}
    </section>
  );
}

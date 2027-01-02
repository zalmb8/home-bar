"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { confirmRefusal } from "@/components/access/admin-refusal";
import { LocalTime, Pager, useHydrated } from "@/components/access/ui";
import { countPhrase } from "@/components/access/format";
import {
  Badge,
  Button,
  CheckIcon,
  CloseIcon,
  ConfirmDialog,
  errorTextClass,
  type FocusRef,
  formatRatingValue,
  inputFieldClass,
  segmentedItemClasses,
  Sheet,
  StarIcon,
  surfaceCardClass,
} from "@/components/ui";
import { describe, request, type Failure, type Result } from "@/components/catalog/admin/api";
import { clearDrafts } from "@/components/shell/AppHeader";
import type {
  ModerationGuestProfile,
  ModerationReview,
  RetainedHide,
} from "@/modules/reviews/moderation-service";

import { ReviewerAvatar } from "./ReviewerAvatar";
import { countCodePoints, hideBody, MAX_REASON } from "./text";

const card = `space-y-3 ${surfaceCardClass}`;

interface Page<T> {
  items: T[];
  pagination: { limit: number; offset: number; total: number; hasMore: boolean };
}

type DialogFocus = { returnFocusRef: FocusRef; fallbackFocusRef: FocusRef };

interface Named {
  id: string;
  name: string;
}

interface Filters {
  cocktail: Named | null;
  author: Named | null;
  sort: string;
  offset: number;
}

const PAGE_SIZE = 50;
const noFilters = { cocktail: null, author: null, offset: 0 };
const INITIAL_QUEUE: Filters & { visibility: string } = { ...noFilters, sort: "-updatedAt", visibility: "all" };
const INITIAL_HIDES: Filters & { orphanedOnly: boolean } = { ...noFilters, sort: "-hiddenAt", orphanedOnly: false };

const guestName = (guest: ModerationGuestProfile) => guest.displayName.trim() || "Unnamed guest";
const actorLabel = { cohost: "Co-Host", api_token: "API Token" } as const;
// Even columns on a phone, so that buttons of different widths do not wrap raggedly.
const cardActions = "grid grid-cols-2 gap-2 md:flex md:flex-wrap";

/** Calls the API, leaving the page as soon as this browser may no longer moderate. */
function useModerationApi() {
  return useCallback(async <T,>(path: string, method?: string, body?: unknown): Promise<Result<T>> => {
    let result = await request<T>(path, method, body);
    if (!result.ok && result.code === "FORBIDDEN_COHOST_REQUIRED") result = await confirmRefusal(result);
    if (!result.ok) {
      // Drafts go only when the role is confirmed removed: an expired session signs back in to them.
      const removed = result.code === "FORBIDDEN_COHOST_REQUIRED";
      if (removed || result.status === 401 || result.code === "FORBIDDEN_SCOPE") {
        if (removed) clearDrafts();
        location.assign(removed ? "/" : "/gate");
        // Never settles: the page is going away, so nothing should react to this answer.
        return new Promise<never>(() => {});
      }
    }
    return result;
  }, []);
}

type Call = ReturnType<typeof useModerationApi>;

function usePage<T>(path: string | null, version: number, initial: Page<T> | null, call: Call) {
  const [page, setPage] = useState(initial);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = path === null ? null : `${version} ${path}`;

  useEffect(() => {
    if (path === null) return;
    let stale = false;
    void call<Page<T>>(path).then((result) => {
      if (stale) return;
      setLoaded(`${version} ${path}`);
      if (!result.ok) return setError(describe(result));
      setError(null);
      setPage(result.data);
    });
    return () => {
      stale = true;
    };
  }, [path, version, call]);

  return { page, error, loading: key !== null && key !== loaded };
}

function queryString(filters: Filters, extra: Record<string, string>, authorParam: string) {
  return new URLSearchParams({
    ...extra,
    ...(filters.cocktail ? { cocktailId: filters.cocktail.id } : {}),
    ...(filters.author ? { [authorParam]: filters.author.id } : {}),
    sort: filters.sort,
    limit: String(PAGE_SIZE),
    offset: String(filters.offset),
  }).toString();
}

function Select({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: [string, string][];
  onChange: (value: string) => void;
}) {
  const hydrated = useHydrated();
  return (
    <label className="block min-w-44 flex-1 space-y-1 text-sm md:max-w-56">
      <span className="text-ink-muted">{label}</span>
      <select className={inputFieldClass} value={value} disabled={!hydrated} onChange={(event) => onChange(event.target.value)}>
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

function ActiveFilters({ filters, onClear }: { filters: Filters; onClear: (key: "cocktail" | "author") => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      {(["cocktail", "author"] as const).map((key) => {
        const filter = filters[key];
        return (
          filter && (
            <Button key={key} className="max-w-full" onClick={() => onClear(key)}>
              <span className="min-w-0 wrap-anywhere">
                {key === "cocktail" ? "Cocktail" : "Author"}: <bdi>{filter.name}</bdi>
              </span>
              <CloseIcon className="ml-2 shrink-0" />
              <span className="sr-only">, clear filter</span>
            </Button>
          )
        );
      })}
    </div>
  );
}

const CocktailLink = ({ id, name }: { id: string; name: string }) => (
  <Link
    href={`/cocktails/${id}`}
    prefetch={false}
    className="inline-flex min-h-[44px] max-w-full min-w-[44px] items-center font-semibold underline underline-offset-4 wrap-anywhere"
  >
    <bdi className="min-w-0">{name}</bdi>
  </Link>
);

const Reason = ({ reason }: { reason: string | null }) => (
  <p className="whitespace-pre-wrap wrap-anywhere">
    <span className="text-ink-muted">Reason: </span>
    {reason === null ? <span className="text-ink-muted">No reason recorded</span> : <bdi>{reason}</bdi>}
  </p>
);

function ReviewCard({
  review,
  disabled,
  onHide,
  onUnhide,
  onDelete,
  onFilterCocktail,
  onFilterAuthor,
  onRemoveGuest,
}: {
  review: ModerationReview;
  disabled: boolean;
  onHide: () => void;
  onUnhide: () => void;
  onDelete: () => void;
  onFilterCocktail: () => void;
  onFilterAuthor: () => void;
  onRemoveGuest: () => void;
}) {
  const hidden = review.visibility === "hidden";
  return (
    <li data-testid="moderation-review" className={card}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CocktailLink id={review.cocktailId} name={review.cocktailName} />
        {hidden && <Badge tone="warn">Hidden</Badge>}
      </div>
      <div className="flex items-center gap-3">
        <ReviewerAvatar avatarUrl={review.author.avatarUrl} displayName={review.author.displayName} />
        <div className="min-w-0">
          <p className="font-medium wrap-anywhere">
            <bdi>{review.author.displayName}</bdi>
          </p>
          <p className="text-sm text-ink-muted">
            <span className="text-accent-2">
              {formatRatingValue(review.rating)} <StarIcon className="inline align-[-0.125em]" />
              <span className="sr-only"> stars</span>
            </span>{" "}
            · <LocalTime iso={review.updatedAt} />
          </p>
        </div>
      </div>
      {review.comment && (
        <p className="whitespace-pre-wrap wrap-anywhere">
          <bdi>{review.comment}</bdi>
        </p>
      )}
      {review.moderation && (
        <div className="space-y-1 border-l-2 border-warn-border pl-3 text-sm">
          <p>
            Hidden by {actorLabel[review.moderation.hiddenByActorType]} · <LocalTime iso={review.moderation.hiddenAt} />
          </p>
          <Reason reason={review.moderation.reason} />
        </div>
      )}
      <div className={cardActions}>
        <Button disabled={disabled} onClick={onHide}>
          {hidden ? "Edit hide reason" : "Hide"}
        </Button>
        {hidden && (
          <Button disabled={disabled} onClick={onUnhide}>
            Show again
          </Button>
        )}
        <Button variant="danger" disabled={disabled} onClick={onDelete}>
          Delete
        </Button>
      </div>
      <div className={`${cardActions} border-t border-border-subtle pt-3`}>
        <Button disabled={disabled} onClick={onFilterCocktail}>
          This cocktail only
        </Button>
        <Button disabled={disabled} onClick={onFilterAuthor}>
          This author only
        </Button>
        <Button variant="danger" disabled={disabled} onClick={onRemoveGuest}>
          Remove guest data…
        </Button>
      </div>
    </li>
  );
}

function HideCard({
  hide,
  disabled,
  onClear,
  onFilterCocktail,
  onFilterAuthor,
  onRemoveGuest,
}: {
  hide: RetainedHide;
  disabled: boolean;
  onClear: () => void;
  onFilterCocktail: () => void;
  onFilterAuthor: () => void;
  onRemoveGuest: () => void;
}) {
  return (
    <li data-testid="retained-hide" className={card}>
      <CocktailLink id={hide.cocktailId} name={hide.cocktailName} />
      <p className="font-medium wrap-anywhere">
        <bdi>{hide.authorDisplayName}</bdi>
      </p>
      <p>
        <Badge tone={hide.hasActiveReview ? "neutral" : "warn"}>
          {hide.hasActiveReview ? "Active hidden review" : "Guest deleted review — still hidden"}
        </Badge>
      </p>
      <div className="space-y-1 text-sm">
        <p>
          Hidden by {actorLabel[hide.hiddenByActorType]} · <LocalTime iso={hide.hiddenAt} />
        </p>
        <Reason reason={hide.reason} />
      </div>
      <div className={cardActions}>
        <Button disabled={disabled} onClick={onClear}>
          Clear hide
        </Button>
        <Button disabled={disabled} onClick={onFilterCocktail}>
          This cocktail only
        </Button>
        <Button disabled={disabled} onClick={onFilterAuthor}>
          This author only
        </Button>
        <Button variant="danger" disabled={disabled} onClick={onRemoveGuest}>
          Remove guest data…
        </Button>
      </div>
    </li>
  );
}

function GuestCard({
  guest,
  disabled,
  onRemove,
}: {
  guest: ModerationGuestProfile;
  disabled: boolean;
  onRemove: () => void;
}) {
  const name = guestName(guest);
  const ready = guest.profilePurgeEligible;
  return (
    <li data-testid="guest-profile" className={card}>
      <div className="flex items-center gap-3">
        <ReviewerAvatar avatarUrl={guest.avatarUrl} displayName={name} />
        <div className="min-w-0">
          <p className="font-medium wrap-anywhere">
            <bdi>{name}</bdi>
          </p>
          <p className="text-sm text-ink-muted">
            Joined <LocalTime iso={guest.createdAt} />
          </p>
        </div>
      </div>
      <p className="font-mono text-xs break-all text-ink-muted">User ID: {guest.userId}</p>
      {(guest.reviewCount > 0 || guest.hideCount > 0) && (
        <p className="text-sm">{countPhrase([guest.reviewCount, "review"], [guest.hideCount, "hide"])}</p>
      )}
      <p>
        {ready ? (
          <Badge tone="warn">Ready to purge</Badge>
        ) : (
          <span className="text-sm text-ink-muted">Has reviews or hidden reviews</span>
        )}
      </p>
      <div className="flex">
        <Button variant="danger" className="w-full md:w-auto" disabled={disabled} onClick={onRemove}>
          {ready ? "Purge guest profile" : "Remove guest…"}
        </Button>
      </div>
    </li>
  );
}

function ActionError({ message }: { message: string | null }) {
  return (
    message && (
      <p role="alert" className={errorTextClass}>
        {message}
      </p>
    )
  );
}

function HideDialog({
  review,
  call,
  onClose,
  onDone,
  focus,
}: {
  focus: DialogFocus;
  review: ModerationReview;
  call: Call;
  onClose: () => void;
  onDone: (result: Result<unknown>) => void;
}) {
  const stored = review.moderation?.reason ?? null;
  const [reason, setReason] = useState(stored ?? "");
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const count = countCodePoints(reason);
  const tooLong = count > MAX_REASON;
  const rehide = review.visibility === "hidden";

  async function save() {
    setBusy(true);
    setError(null);
    setFieldError(null);
    const result = await call(`/api/v1/reviews/${review.id}/hide`, "POST", hideBody(reason, stored));
    setBusy(false);
    if (result.ok || result.status === 404) return onDone(result);
    const field = result.details.fields?.find((issue) => issue.field === "reason");
    if (field) setFieldError(field.message);
    else setError(describe(result));
  }

  return (
    <Sheet title={rehide ? "Update hide reason" : "Hide review"} onDismiss={onClose} dismissable={!busy} {...focus}>
      <p className="text-sm">
        Hiding excludes this Review from guests, Aggregate Ratings, and Promotion Mode. The hide stays active even
        if the author edits or self-deletes and resubmits.
      </p>
      <p className="text-sm text-ink-muted wrap-anywhere">
        <bdi className="block">{review.author.displayName}</bdi>on <bdi>{review.cocktailName}</bdi>
      </p>
      <div className="space-y-1">
        <label htmlFor="hide-reason" className="block text-sm">
          Reason (optional, Co-Hosts only)
        </label>
        <textarea
          id="hide-reason"
          rows={3}
          value={reason}
          disabled={busy}
          aria-invalid={tooLong || fieldError !== null}
          onChange={(event) => {
            setReason(event.target.value);
            setFieldError(null);
          }}
          className={`${inputFieldClass} ${tooLong || fieldError ? "border-danger-border!" : ""}`}
        />
        <p className={`text-right text-sm ${tooLong ? "font-semibold text-danger" : "text-ink-muted"}`}>
          {count} / {MAX_REASON}
        </p>
        <ActionError message={fieldError} />
      </div>
      <ActionError message={error} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy || tooLong} onClick={save}>
          {rehide ? "Save reason" : "Hide review"}
        </Button>
      </div>
    </Sheet>
  );
}

function RemovalDialog({
  title,
  confirmLabel,
  path,
  call,
  onClose,
  onDone,
  focus,
  children,
}: {
  focus: DialogFocus;
  title: string;
  confirmLabel: string;
  path: string;
  call: Call;
  onClose: () => void;
  onDone: (result: Result<unknown>) => void;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    const result = await call(path, "DELETE");
    setBusy(false);
    if (result.ok || result.status === 404) return onDone(result);
    setError(describe(result));
  }

  return (
    <ConfirmDialog
      title={title}
      confirmLabel={confirmLabel}
      busy={busy}
      onConfirm={confirm}
      onCancel={onClose}
      {...focus}
    >
      {children}
      <ActionError message={error} />
    </ConfirmDialog>
  );
}

interface Removal {
  deletedReviews: number;
  deletedHides: number;
  profilePurgeEligible: boolean;
}

interface Purge {
  sessionsRevoked: number;
  avatarCleanupEnqueued: boolean;
}

interface Conflict {
  isActiveCoHost?: boolean;
  remainingReviews?: number;
  retainedHides?: number;
}

function removedSummary({ deletedReviews, deletedHides }: Removal): string {
  const deleted = countPhrase([deletedReviews, "review"], [deletedHides, "hide"]);
  return deleted ? `Step 1 done: deleted ${deleted}.` : "Step 1 done: there was nothing to delete.";
}

/**
 * REV-002 [D6]: remove the Reviews and hides, then, only if eligible, purge the profile.
 * `resume` opens at Step 2, for a guest who has nothing left to remove.
 */
function GuestRemovalDialog({
  guest,
  resume,
  call,
  onClose,
  onChanged,
  focus,
}: {
  focus: DialogFocus;
  guest: Named;
  resume: boolean;
  call: Call;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [resumed, setResumed] = useState(resume);
  const [purge, setPurge] = useState<Purge | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A step swap removes the button that was pressed, so move focus to the new step. Not on open.
  const step = useRef<HTMLElement | null>(null);
  const setStep = useCallback((node: HTMLElement | null) => {
    step.current = node;
  }, []);
  useEffect(() => {
    if (removal || purge || resumed !== resume) step.current?.focus();
  }, [removal, purge, resumed, resume]);

  const message = (result: Failure) =>
    result.status === 404 ? "This guest profile no longer exists." : describe(result);

  async function removeReviews() {
    setBusy(true);
    setError(null);
    const result = await call<Removal>(`/api/v1/moderation/users/${guest.id}/reviews?confirm=true`, "DELETE");
    setBusy(false);
    // Also after a failure: the server may have applied it.
    onChanged();
    if (!result.ok) return setError(message(result));
    setConflict(null);
    setRemoval(result.data);
  }

  async function purgeProfile() {
    setBusy(true);
    setError(null);
    const result = await call<Purge>(`/api/v1/users/${guest.id}?confirm=true`, "DELETE");
    setBusy(false);
    onChanged();
    if (result.ok) return setPurge(result.data);
    if (result.code === "REFERENCE_CONFLICT") {
      const details = result.details as Conflict;
      // Nothing was deleted in this dialog yet, so go back to Step 1 and its warning.
      if (!details.isActiveCoHost) setResumed(false);
      return setConflict(details);
    }
    setError(message(result));
  }

  const close = (label: string) => (
    <Button disabled={busy} onClick={onClose}>
      {label}
    </Button>
  );
  const danger = (label: string, action: () => void) => (
    <Button variant="danger" disabled={busy} onClick={action}>
      {label}
    </Button>
  );
  const actions = "flex flex-wrap justify-end gap-2";
  const remaining = countPhrase(
    [conflict?.remainingReviews ?? 0, "review"],
    [conflict?.retainedHides ?? 0, "hide"],
  );
  const counts = remaining && <p>Remaining: {remaining}.</p>;
  const warning = "space-y-1 rounded-lg border border-warn-border bg-warn-tint p-3 text-sm";

  return (
    <Sheet title="Remove guest reviews and profile" onDismiss={onClose} dismissable={!busy} {...focus}>
      <p className="font-medium wrap-anywhere">
        <bdi>{guest.name}</bdi>
      </p>
      <p className="font-mono text-xs break-all text-ink-muted">User ID: {guest.id}</p>
      {!removal && !resumed ? (
        <>
          {conflict && (
            <div role="alert" className={warning}>
              <p>The profile was not purged: this guest has new activity.</p>
              {counts}
            </div>
          )}
          <p ref={setStep} tabIndex={-1} className="text-sm">
            Step 1: permanently delete every Review by this person and clear every hide on them, across all Cocktails.
            This cannot be undone.
          </p>
          <ActionError message={error} />
          <div className={actions}>
            {close("Cancel")}
            {danger("Delete all reviews", removeReviews)}
          </div>
        </>
      ) : (
        <>
          {(removal || !conflict) && (
            <p role="status" className="text-sm text-ready">
              {removal
                ? removedSummary(removal)
                : "This guest has no reviews or hidden reviews left."}
            </p>
          )}
          {removal && !removal.profilePurgeEligible ? (
            <>
              <h3 ref={setStep} tabIndex={-1} className="text-sm">
                All reviews and hidden reviews removed. Active Household Co-Host profiles cannot be purged.
              </h3>
            </>
          ) : purge ? (
            <>
              <p ref={setStep} tabIndex={-1} role="status" className="text-sm text-ready">
                Guest profile purged. Sessions revoked: {purge.sessionsRevoked}.{" "}
                {purge.avatarCleanupEnqueued ? "Stored avatar queued for deletion." : "There was no stored avatar."}
              </p>
            </>
          ) : (
            <section aria-label="Step 2" className="space-y-3 border-t border-danger-border pt-3">
              <h3 ref={setStep} tabIndex={-1} className="font-semibold">
                Step 2: Permanently purge guest profile and avatar
              </h3>
              <p className="text-sm">
                Removes the guest&apos;s profile, active sessions and stored avatar copy, which also excludes them from
                future exports. This cannot be undone.
              </p>
              {conflict && (
                <div role="alert" className={warning}>
                  <p>
                    {conflict.isActiveCoHost
                      ? "This person is now an active Household Co-Host and cannot be purged."
                      : "The profile was not purged: new activity arrived after Step 1. Run Step 1 again, then retry."}
                  </p>
                  {counts}
                </div>
              )}
              <ActionError message={error} />
              <div className={actions}>
                {close("Keep profile")}
                {!conflict && danger("Purge guest profile", purgeProfile)}
                {conflict && !conflict.isActiveCoHost && danger("Re-run step 1", removeReviews)}
              </div>
            </section>
          )}
        </>
      )}
    </Sheet>
  );
}

type Dialog =
  | { kind: "hide"; review: ModerationReview }
  | { kind: "delete"; review: ModerationReview }
  | { kind: "clear"; hide: RetainedHide }
  | { kind: "guest"; guest: Named; resume?: boolean };

export function ModerationDashboard({ initial }: { initial: Page<ModerationReview> }) {
  const call = useModerationApi();
  const hydrated = useHydrated();
  const [tab, setTab] = useState<"queue" | "hides" | "guests">("queue");
  const [queue, setQueue] = useState(INITIAL_QUEUE);
  const [hides, setHides] = useState(INITIAL_HIDES);
  const [guestOffset, setGuestOffset] = useState(0);
  const [version, setVersion] = useState(0);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  // Set once a dialog has changed the list: the row that opened it may be about to leave.
  const afterChange = useRef<HTMLElement | null>(null);
  const focus: DialogFocus = { returnFocusRef: afterChange, fallbackFocusRef: panel };
  const openDialog = (next: Dialog) => {
    afterChange.current = null;
    setDialog(next);
  };

  // The server rendered the first page of the untouched queue.
  const reviews = usePage<ModerationReview>(
    tab === "queue" && (version > 0 || queue !== INITIAL_QUEUE)
      ? `/api/v1/moderation/reviews?${queryString(queue, { visibility: queue.visibility }, "authorId")}`
      : null,
    version,
    initial,
    call,
  );
  const retained = usePage<RetainedHide>(
    tab === "hides"
      ? `/api/v1/moderation/hides?${queryString(hides, { orphanedOnly: String(hides.orphanedOnly) }, "authorUserId")}`
      : null,
    version,
    null,
    call,
  );
  const guests = usePage<ModerationGuestProfile>(
    tab === "guests" ? `/api/v1/moderation/users?limit=${PAGE_SIZE}&offset=${guestOffset}` : null,
    version,
    null,
    call,
  );
  const current = { queue: reviews, hides: retained, guests }[tab];
  const offsetShown = { queue: queue.offset, hides: hides.offset, guests: guestOffset }[tab];

  // Removing the last rows of the last page steps back to the one before.
  const emptiedOffset = !current.loading && current.page?.items.length === 0 ? current.page.pagination.offset : 0;
  if (emptiedOffset > 0 && offsetShown === emptiedOffset) {
    const offset = Math.max(0, emptiedOffset - PAGE_SIZE);
    if (tab === "queue") setQueue({ ...queue, offset });
    else if (tab === "hides") setHides({ ...hides, offset });
    else setGuestOffset(offset);
  }

  const patch = (change: Partial<Filters>) => {
    setNotice(null);
    setError(null);
    if (tab === "queue") setQueue((value) => ({ ...value, offset: 0, ...change }));
    else if (tab === "hides") setHides((value) => ({ ...value, offset: 0, ...change }));
    else setGuestOffset(change.offset ?? 0);
  };
  const reload = () => setVersion((value) => value + 1);

  function done(result: Result<unknown>, success: string, removesRow = false) {
    if (removesRow || !result.ok) afterChange.current = panel.current;
    setDialog(null);
    setError(null);
    setNotice(result.ok ? success : "That item no longer exists. The list was refreshed.");
    reload();
  }

  async function unhide(review: ModerationReview) {
    setBusy(true);
    setNotice(null);
    setError(null);
    const result = await call(`/api/v1/reviews/${review.id}/unhide`, "POST");
    setBusy(false);
    if (result.ok || result.status === 404) return done(result, "Review is visible again.");
    setError(describe(result));
  }

  const disabled = !hydrated || busy;
  const removeGuest = (guest: Named) => openDialog({ kind: "guest", guest });
  const tabs = [
    ["queue", "Reviews queue"],
    ["hides", "Hidden reviews"],
    ["guests", "Guest profiles"],
  ] as const;
  const tabLabel = tabs.find(([value]) => value === tab)![1];
  const emptyText = { queue: "No Reviews match.", hides: "No hidden reviews match.", guests: "No guest profiles." }[tab];

  return (
    <div className="space-y-3">
      <div
        role="tablist"
        aria-label="Moderation views"
        className="grid grid-cols-3 gap-1 rounded-xl border border-border-subtle bg-surface p-1"
      >
        {tabs.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            disabled={!hydrated}
            className={segmentedItemClasses(tab === value)}
            onClick={() => {
              setTab(value);
              setNotice(null);
              setError(null);
              reload();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div ref={panel} tabIndex={-1} role="tabpanel" aria-label={tabLabel} className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          {tab === "queue" ? (
            <>
              <Select
                label="Visibility"
                value={queue.visibility}
                options={[
                  ["all", "All"],
                  ["visible", "Visible"],
                  ["hidden", "Hidden"],
                ]}
                onChange={(visibility) => setQueue((value) => ({ ...value, visibility, offset: 0 }))}
              />
              <Select
                label="Sort"
                value={queue.sort}
                options={[
                  ["-updatedAt", "Recently updated"],
                  ["-createdAt", "Recently created"],
                  ["-rating", "Highest rated"],
                  ["rating", "Lowest rated"],
                ]}
                onChange={(sort) => patch({ sort })}
              />
            </>
          ) : tab === "hides" ? (
            <>
              <Button
                role="checkbox"
                aria-checked={hides.orphanedOnly}
                disabled={!hydrated}
                className="w-full gap-2 md:w-auto"
                onClick={() => setHides((value) => ({ ...value, orphanedOnly: !value.orphanedOnly, offset: 0 }))}
              >
                <span aria-hidden="true" className="flex h-5 w-5 items-center justify-center rounded border border-border-control">
                  {hides.orphanedOnly && <CheckIcon className="text-ready" />}
                </span>
                Only reviews the guest deleted
              </Button>
              <Select
                label="Sort"
                value={hides.sort}
                options={[
                  ["-hiddenAt", "Recently hidden"],
                  ["hiddenAt", "Oldest hidden"],
                ]}
                onChange={(sort) => patch({ sort })}
              />
            </>
          ) : null}
        </div>
        {tab !== "guests" && (
          <ActiveFilters filters={tab === "queue" ? queue : hides} onClear={(key) => patch({ [key]: null })} />
        )}
        <p role="status" className="text-sm text-ready empty:hidden">
          {notice}
        </p>
        <ActionError message={error ?? current.error} />
        {current.loading && <p className="text-sm text-ink-muted">Loading…</p>}
        {current.page && current.page.items.length === 0 && !current.loading && (
          <p className="text-ink-muted">{emptyText}</p>
        )}
        {tab === "queue" ? (
          <ul aria-label="Reviews" className="space-y-3">
            {reviews.page?.items.map((review) => (
              <ReviewCard
                key={review.id}
                review={review}
                disabled={disabled}
                onHide={() => openDialog({ kind: "hide", review })}
                onUnhide={() => void unhide(review)}
                onDelete={() => openDialog({ kind: "delete", review })}
                onFilterCocktail={() => patch({ cocktail: { id: review.cocktailId, name: review.cocktailName } })}
                onFilterAuthor={() => patch({ author: { id: review.author.userId, name: review.author.displayName } })}
                onRemoveGuest={() => removeGuest({ id: review.author.userId, name: review.author.displayName })}
              />
            ))}
          </ul>
        ) : tab === "hides" ? (
          <ul aria-label="Hidden reviews" className="space-y-3">
            {retained.page?.items.map((hide) => (
              <HideCard
                key={hide.id}
                hide={hide}
                disabled={disabled}
                onClear={() => openDialog({ kind: "clear", hide })}
                onFilterCocktail={() => patch({ cocktail: { id: hide.cocktailId, name: hide.cocktailName } })}
                onFilterAuthor={() => patch({ author: { id: hide.authorUserId, name: hide.authorDisplayName } })}
                onRemoveGuest={() => removeGuest({ id: hide.authorUserId, name: hide.authorDisplayName })}
              />
            ))}
          </ul>
        ) : (
          <ul aria-label="Guest profiles" className="space-y-3">
            {guests.page?.items.map((guest) => (
              <GuestCard
                key={guest.userId}
                guest={guest}
                disabled={disabled}
                onRemove={() =>
                  openDialog({
                    kind: "guest",
                    guest: { id: guest.userId, name: guestName(guest) },
                    resume: guest.profilePurgeEligible,
                  })
                }
              />
            ))}
          </ul>
        )}
        {current.page && (
          <Pager
            page={current.page}
            move={(direction) => {
              const offset = Math.max(0, current.page!.pagination.offset + direction * PAGE_SIZE);
              patch({ offset });
              // After a failed load the offset is the one already asked for, so ask again.
              reload();
            }}
          />
        )}
      </div>

      {dialog?.kind === "hide" && (
        <HideDialog
          focus={focus}
          review={dialog.review}
          call={call}
          onClose={() => setDialog(null)}
          onDone={(result) =>
            done(
              result,
              dialog.review.visibility === "hidden" ? "Hide reason saved." : "Review hidden.",
              queue.visibility !== "all",
            )
          }
        />
      )}
      {dialog?.kind === "delete" && (
        <RemovalDialog
          focus={focus}
          title="Delete review?"
          confirmLabel="Delete permanently"
          path={`/api/v1/reviews/${dialog.review.id}`}
          call={call}
          onClose={() => setDialog(null)}
          onDone={(result) => done(result, "Review permanently deleted.", true)}
        >
          <p className="text-sm">
            Permanently deletes this Review AND clears any hide on it, so this guest can submit a fresh, visible
            Review later.
          </p>
          <p className="text-sm text-ink-muted wrap-anywhere">
            <bdi className="block">{dialog.review.author.displayName}</bdi>on <bdi>{dialog.review.cocktailName}</bdi>
          </p>
        </RemovalDialog>
      )}
      {dialog?.kind === "clear" && (
        <RemovalDialog
          focus={focus}
          title="Clear hide?"
          confirmLabel="Clear hide"
          path={`/api/v1/moderation/hides/${dialog.hide.id}`}
          call={call}
          onClose={() => setDialog(null)}
          onDone={(result) => done(result, "Hide cleared.", true)}
        >
          <p className="text-sm">
            Removes the hide for this guest on this Cocktail so they can submit a visible Review (or restores
            their active hidden Review to visible).
          </p>
          <p className="text-sm text-ink-muted wrap-anywhere">
            <bdi className="block">{dialog.hide.authorDisplayName}</bdi>on <bdi>{dialog.hide.cocktailName}</bdi>
          </p>
        </RemovalDialog>
      )}
      {dialog?.kind === "guest" && (
        <GuestRemovalDialog
          focus={focus}
          guest={dialog.guest}
          resume={dialog.resume ?? false}
          call={call}
          onClose={() => setDialog(null)}
          onChanged={() => {
            afterChange.current = panel.current;
            reload();
          }}
        />
      )}
    </div>
  );
}

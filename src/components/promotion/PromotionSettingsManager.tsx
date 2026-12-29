"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";

import { signInHref } from "@/components/access/format";
import { buttonPrimary, buttonSecondary, cardClass, errorClass, inputClass, LocalTime, useHydrated } from "@/components/access/ui";
import { describe, request, type Failure } from "@/components/catalog/admin/api";
import { registerDraftCleanup } from "@/components/shell/AppHeader";
import type { CocktailCard } from "@/modules/catalog/read-service";
import type { IneligiblePinnedCocktail, PromotionSettings } from "@/modules/promotion/deck-service";

import { loadCatalog } from "./admin-catalog";
import {
  bodyOf,
  clearSettingsDraft,
  draftOf,
  loadSettingsDraft,
  movePin,
  overrideOf,
  sameDraft,
  secondsError,
  setOverride,
  storeSettingsDraft,
  type Bounds,
  type Draft,
  type Override,
  type Range,
} from "./admin-draft";
import { signedOut } from "./admin-session";
import { PromotionDeckPreview } from "./PromotionDeckPreview";

const SETTINGS = "/api/v1/promotion/settings";
const pill = "inline-flex rounded-full border px-2 py-0.5 text-xs";
const amberPill = `${pill} border-amber-500 text-amber-300`;
const panel = "space-y-2 rounded-lg border p-3";
const pinButton = `${buttonSecondary} whitespace-nowrap !px-1`;
const OVERRIDES: [Override, string][] = [
  ["default", "Default"],
  ["pinned", "Pinned"],
  ["excluded", "Excluded"],
];
const REASONS: Record<IneligiblePinnedCocktail["reasons"][number], string> = {
  NOT_MAKEABLE: "Missing required ingredients",
  NO_HERO_PHOTO: "No cover photo",
};

interface Saved {
  draft: Draft;
  updatedAt: string;
  ineligible: IneligiblePinnedCocktail[];
}

const cocktailKey = (id: string) => `cocktail:${id}`;

/** A list error is numbered by position in the body sent, so it is re-keyed to the Cocktail at that position. */
function errorKey(field: string, submitted: Draft): string {
  const [list, index] = field.split(".");
  const ids = list === "pinnedCocktailIds" ? submitted.pinned : list === "excludedCocktailIds" ? submitted.excluded : null;
  const id = ids?.[Number(index)];
  return id ? cocktailKey(id) : field;
}

const savedOf = (settings: PromotionSettings): Saved => ({
  draft: draftOf(settings),
  updatedAt: settings.updatedAt,
  ineligible: settings.ineligiblePinnedCocktails,
});

export function PromotionSettingsManager({ bounds }: { bounds: Bounds }) {
  const hydrated = useHydrated();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [catalog, setCatalog] = useState<CocktailCard[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState<"save" | "reload" | null>(null);
  const [conflictAt, setConflictAt] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [previewVersion, setPreviewVersion] = useState(0);
  // The saved `updatedAt` the unsaved edits began from, which is what a save expects to replace.
  const [baseUpdatedAt, setBaseUpdatedAt] = useState("");
  const [restored, setRestored] = useState<{ savedAt?: string } | null>(null);
  const signingOut = useRef(false);
  // Only the newest settings read or write may apply its answer.
  const settingsSequence = useRef(0);
  const catalogSequence = useRef(0);

  const onFailure = useCallback((failure: Failure) => {
    if (signedOut(failure)) setExpired(true);
    return describe(failure);
  }, []);

  /** Replaces the draft with the server's settings, or with the unsaved one kept in this tab. */
  const readSettings = useCallback(async (restore = true) => {
    const sequence = ++settingsSequence.current;
    const result = await request<PromotionSettings>(SETTINGS);
    if (sequence !== settingsSequence.current) return false;
    if (!result.ok) {
      setLoadError(onFailure(result));
      return false;
    }
    const next = savedOf(result.data);
    const stored = restore ? loadSettingsDraft() : null;
    const kept = stored && !sameDraft(stored.draft, next.draft) ? stored : null;
    setSaved(next);
    setDraft(kept?.draft ?? next.draft);
    // A draft that lost its starting version counts as out of date, so a save asks before replacing.
    setBaseUpdatedAt(kept ? (kept.baseUpdatedAt ?? new Date(0).toISOString()) : next.updatedAt);
    setRestored(kept ? { savedAt: kept.savedAt } : null);
    setLoadError(null);
    setExpired(false);
    return true;
  }, [onFailure]);

  const readCatalog = useCallback(async () => {
    const sequence = ++catalogSequence.current;
    const result = await loadCatalog();
    if (sequence !== catalogSequence.current) return;
    if (!result.ok) return setCatalogError(onFailure(result));
    setCatalog(result.data);
    setCatalogError(null);
  }, [onFailure]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set only after the fetch resolves
    void readSettings();
    void readCatalog();
  }, [readSettings, readCatalog]);

  useEffect(
    () =>
      registerDraftCleanup(() => {
        signingOut.current = true;
        clearSettingsDraft();
      }),
    [],
  );

  useEffect(() => {
    if (!draft || !saved || signingOut.current) return;
    if (sameDraft(draft, saved.draft)) clearSettingsDraft();
    else storeSettingsDraft(draft, baseUpdatedAt);
  }, [draft, saved, baseUpdatedAt]);

  function edit(change: (current: Draft) => Draft, field?: string) {
    if (!draft) return;
    const next = change(draft);
    setDraft((current) => current && change(current));
    setNotice(null);
    // Edits undone by hand leave nothing restored, and the next one starts from what is saved now.
    if (saved && sameDraft(next, saved.draft)) {
      setBaseUpdatedAt(saved.updatedAt);
      setRestored(null);
    }
    // A Cocktail's error lasts until its override changes; an error about a whole list, until any list edit.
    const outdated = (key: string) => {
      if (field) return key === field;
      if (key.startsWith("rotationSettings.")) return false;
      const id = key.startsWith("cocktail:") ? key.slice("cocktail:".length) : null;
      return id === null || overrideOf(draft, id) !== overrideOf(next, id);
    };
    setFieldErrors((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !outdated(key))));
  }

  async function save(overwrite = false) {
    if (!draft || !saved || busy) return;
    const submitted = draft;
    const sequence = ++settingsSequence.current;
    setBusy("save");
    setSaveError(null);
    setNotice(null);
    setFieldErrors({});
    const result = await request<PromotionSettings>(SETTINGS, "PUT", bodyOf(submitted, overwrite ? undefined : baseUpdatedAt));
    setBusy(null);
    if (sequence !== settingsSequence.current) return;

    if (result.ok) {
      const next = savedOf(result.data);
      // The form may have unmounted during the save, so its storage effect cannot be relied on.
      const kept = loadSettingsDraft();
      if (kept && kept.baseUpdatedAt === baseUpdatedAt) {
        if (sameDraft(kept.draft, submitted)) clearSettingsDraft();
        else storeSettingsDraft(kept.draft, next.updatedAt);
      }
      setSaved(next);
      setLoadError(null);
      // Edits made while the save was in flight stay, and show as unsaved.
      setDraft((current) => (current === submitted ? next.draft : current));
      setBaseUpdatedAt(next.updatedAt);
      setRestored(null);
      setConflictAt(null);
      setExpired(false);
      setNotice("Settings saved. Paired displays will update within 60 seconds.");
      setPreviewVersion((version) => version + 1);
      return;
    }
    if (result.code === "CONFLICT") {
      const details = result.details as { currentUpdatedAt?: string };
      return setConflictAt(details.currentUpdatedAt ?? "");
    }
    if (result.status === 422 && result.details.fields?.length) {
      setFieldErrors(
        Object.fromEntries(result.details.fields.map(({ field, message }) => [errorKey(field, submitted), message])),
      );
      return setSaveError("Some settings were not accepted. Your edits are kept.");
    }
    setSaveError(`Not saved. ${onFailure(result)} Your edits are kept.`);
  }

  async function reload() {
    setBusy("reload");
    setSaveError(null);
    setNotice(null);
    setFieldErrors({});
    const loaded = await readSettings(false);
    setBusy(null);
    if (!loaded) return;
    setConflictAt(null);
    setPreviewVersion((version) => version + 1);
    void readCatalog();
  }

  function discard() {
    // After a 409 the settings on screen are known to be old, so fetch the newer ones.
    if (conflictAt !== null) return void reload();
    if (!saved) return;
    setDraft(saved.draft);
    setBaseUpdatedAt(saved.updatedAt);
    setRestored(null);
    setSaveError(null);
    setFieldErrors({});
    setNotice(null);
  }

  const slideError = draft && (secondsError(draft.slideDuration, bounds.slide) ?? fieldErrors["rotationSettings.slideDurationSeconds"]);
  const commentError =
    draft && (secondsError(draft.commentSeconds, bounds.comment) ?? fieldErrors["rotationSettings.commentRotationSeconds"]);
  const invalid =
    !draft ||
    secondsError(draft.slideDuration, bounds.slide) !== null ||
    secondsError(draft.commentSeconds, bounds.comment) !== null;
  const dirty = !!draft && !!saved && !sameDraft(draft, saved.draft);
  const locked = !hydrated || busy === "reload";
  const stale = !!saved && baseUpdatedAt !== saved.updatedAt;
  const discardDraft = (
    <button type="button" className={buttonSecondary} disabled={busy !== null} onClick={discard}>
      Discard draft
    </button>
  );

  return (
    <div className="space-y-4">
      <p>
        <Link href="/admin/displays" prefetch={false} className="inline-flex min-h-[44px] items-center underline underline-offset-4">
          Manage Paired Displays
        </Link>
      </p>
      {expired && (
        <div role="alert" className={`${panel} border-amber-500 bg-amber-950`}>
          <p>Session expired — please sign in again. Unsaved edits are kept as a draft in this tab.</p>
          <a className={buttonPrimary} href={signInHref("/admin/promotion")}>
            Sign in again
          </a>
        </div>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <div className="min-w-0 space-y-4">
          {loadError && (
            <div role="alert" className={`${panel} border-red-500`}>
              <p className={errorClass}>Could not load the settings. {loadError}</p>
              <button
                type="button"
                className={buttonSecondary}
                disabled={busy !== null}
                // With a draft on screen this is a reload: form locked, banners cleared, preview refetched.
                onClick={() => void (saved ? reload() : readSettings())}
              >
                Try again
              </button>
            </div>
          )}
          {!draft && !loadError && <p role="status">Loading settings…</p>}
          {draft && saved && (
            <form
              noValidate
              aria-label="Promotion Mode settings"
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!invalid) void save();
              }}
            >
              {restored && dirty && (
                <div className={`${panel} ${stale ? "border-amber-500" : "border-neutral-600"}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="min-w-0 text-sm text-neutral-300">
                      Restored unsaved draft
                      {restored.savedAt && (
                        <>
                          {" "}
                          from <LocalTime iso={restored.savedAt} />
                        </>
                      )}
                    </p>
                    {discardDraft}
                  </div>
                  {stale && (
                    <p role="alert" className="text-sm text-amber-300">
                      The saved settings changed after this draft was started. Discard the draft to see the current
                      settings, or save to choose which to keep.
                    </p>
                  )}
                </div>
              )}
              <fieldset disabled={locked} className="min-w-0 space-y-4">
                <section aria-labelledby="rotation-heading" className={cardClass}>
                  <h2 id="rotation-heading" className="text-lg font-semibold">
                    Rotation
                  </h2>
                  <Seconds
                    id="slide-duration"
                    label={`Slide Duration (${bounds.slide.min}–${bounds.slide.max} seconds)`}
                    range={bounds.slide}
                    value={draft.slideDuration}
                    error={slideError}
                    onChange={(slideDuration) =>
                      edit((d) => ({ ...d, slideDuration }), "rotationSettings.slideDurationSeconds")
                    }
                  />
                  <label className="flex min-h-[44px] items-center gap-3">
                    <input
                      type="checkbox"
                      className="h-11 w-11 shrink-0 accent-amber-400"
                      checked={draft.rotateComments}
                      onChange={(event) => {
                        const rotateComments = event.target.checked;
                        edit((d) => ({ ...d, rotateComments }), "rotationSettings.rotateCommentsWithinSlide");
                      }}
                    />
                    <span className="min-w-0">Rotate High-Rater Comments within each slide</span>
                  </label>
                  <Seconds
                    id="comment-seconds"
                    label={`Comment Rotation Interval (${bounds.comment.min}–${bounds.comment.max} seconds)`}
                    range={bounds.comment}
                    value={draft.commentSeconds}
                    error={commentError}
                    onChange={(commentSeconds) =>
                      edit((d) => ({ ...d, commentSeconds }), "rotationSettings.commentRotationSeconds")
                    }
                  />
                  {draft.rotateComments && !invalid && Number(draft.commentSeconds) >= Number(draft.slideDuration) && (
                    <p className="text-sm text-amber-300">
                      Comments only rotate within a slide when Comment Rotation Interval is shorter than Slide Duration.
                    </p>
                  )}
                </section>
                <PinnedOrder
                  draft={draft}
                  catalog={catalog}
                  saved={saved}
                  fieldErrors={fieldErrors}
                  onChange={edit}
                />
                <Overrides
                  draft={draft}
                  catalog={catalog}
                  catalogError={catalogError}
                  fieldErrors={fieldErrors}
                  onRetry={() => void readCatalog()}
                  onChange={edit}
                />
              </fieldset>

              {conflictAt !== null && (
                <div role="alert" className={`${panel} border-amber-500 bg-amber-950`}>
                  <p className="font-semibold">Another host just changed these settings</p>
                  <p className="text-sm">
                    Someone saved newer settings
                    {conflictAt && (
                      <>
                        {" "}
                        at <LocalTime iso={conflictAt} /> (<span className="wrap-anywhere">{conflictAt}</span>)
                      </>
                    )}
                    . Your edits are still here.
                  </p>
                  <div className="grid gap-2 sm:flex sm:flex-wrap">
                    <button type="button" className={buttonSecondary} disabled={busy !== null} onClick={() => void reload()}>
                      Reload latest settings
                    </button>
                    <button
                      type="button"
                      className={buttonPrimary}
                      disabled={busy !== null || invalid}
                      onClick={() => void save(true)}
                    >
                      Overwrite with my changes
                    </button>
                  </div>
                </div>
              )}
              {saveError && (
                <div role="alert" className={`${panel} border-red-500`}>
                  <p className={errorClass}>{saveError}</p>
                  {Object.entries(fieldErrors).map(([key, message]) => (
                    <p key={key} className={`${errorClass} wrap-anywhere`}>
                      {describeField(key, catalog)}: {message}
                    </p>
                  ))}
                  <button type="button" className={buttonSecondary} disabled={busy !== null || invalid} onClick={() => void save()}>
                    Try again
                  </button>
                </div>
              )}
              <div>
                <div className="flex flex-wrap items-center gap-3">
                  <button type="submit" className={buttonPrimary} disabled={!hydrated || busy !== null || invalid}>
                    {busy === "save" ? "Saving…" : "Save promotion settings"}
                  </button>
                  {dirty && <span className="text-sm text-amber-300">Unsaved changes</span>}
                  {dirty && !restored && discardDraft}
                  {invalid && <span className={errorClass}>Fix the rotation errors above to save.</span>}
                </div>
                {/* Always mounted, and empty until there is news, so that screen readers announce it. */}
                <div role="status" data-testid="save-status">
                  {notice && <p className={`${panel} mt-4 border-emerald-500 text-emerald-300`}>{notice}</p>}
                </div>
              </div>
            </form>
          )}
        </div>
        <PromotionDeckPreview version={previewVersion} onSignedOut={() => setExpired(true)} />
      </div>
    </div>
  );
}

const nameOf = (id: string, catalog: CocktailCard[] | null, ineligible: IneligiblePinnedCocktail[] = []) =>
  catalog?.find((item) => item.id === id)?.name ??
  ineligible.find((item) => item.cocktailId === id)?.name ??
  "Unnamed cocktail";

/** An error key as the Cocktail or control it is about. */
function describeField(key: string, catalog: CocktailCard[] | null): string {
  if (key.startsWith("cocktail:")) return nameOf(key.slice("cocktail:".length), catalog);
  const labels: Record<string, string> = {
    "rotationSettings.slideDurationSeconds": "Slide Duration",
    "rotationSettings.commentRotationSeconds": "Comment Rotation Interval",
    pinnedCocktailIds: "Pinned cocktails",
    excludedCocktailIds: "Excluded cocktails",
  };
  return labels[key] ?? key;
}

function Seconds({
  id,
  label,
  range,
  value,
  error,
  onChange,
}: {
  id: string;
  label: string;
  range: Range;
  value: string;
  error: string | null | undefined;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm">
        {label}
      </label>
      <input
        id={id}
        type="number"
        inputMode="numeric"
        min={range.min}
        max={range.max}
        step={1}
        value={value}
        aria-invalid={!!error}
        aria-describedby={error ? `${id}-error` : undefined}
        className={`${inputClass} ${error ? "border-red-500" : ""}`}
        onChange={(event) => onChange(event.target.value)}
      />
      {error && (
        <p id={`${id}-error`} className={errorClass}>
          {error}
        </p>
      )}
    </div>
  );
}

function Thumb({ cocktail }: { cocktail: CocktailCard | undefined }) {
  const url = cocktail?.heroPhoto?.variants.thumb.url;
  return url ? (
    // eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative (ADR-003)
    <img src={url} alt="" width={48} height={48} loading="lazy" draggable={false} className="h-12 w-12 shrink-0 rounded-lg object-cover" />
  ) : (
    <span aria-hidden="true" className="h-12 w-12 shrink-0 rounded-lg border border-dashed border-neutral-600 bg-neutral-800" />
  );
}

type Edit = (change: (current: Draft) => Draft) => void;

function PinnedOrder({
  draft,
  catalog,
  saved,
  fieldErrors,
  onChange,
}: {
  draft: Draft;
  catalog: CocktailCard[] | null;
  saved: Saved;
  fieldErrors: Record<string, string>;
  onChange: Edit;
}) {
  const [announcement, setAnnouncement] = useState("");
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const heading = useRef<HTMLHeadingElement>(null);
  // Which buttons should take focus once the new order is on screen, best first.
  const focusNext = useRef<string[] | null>(null);
  const dragged = useRef<string | null>(null);
  const byId = new Map(catalog?.map((item) => [item.id, item]));

  useEffect(() => {
    const wanted = focusNext.current;
    if (!wanted) return;
    focusNext.current = null;
    const target = wanted.map((key) => buttons.current.get(key)).find((button) => button && !button.disabled);
    (target ?? heading.current)?.focus();
  }, [draft.pinned]);

  const register = (key: string) => (button: HTMLButtonElement | null) => {
    if (button) buttons.current.set(key, button);
    else buttons.current.delete(key);
  };

  function move(id: string, to: number, name: string) {
    onChange((current) => movePin(current, id, to));
    setAnnouncement(`${name} moved to position ${to + 1} of ${draft.pinned.length}.`);
  }

  /** Server reasons for a saved pin; for a new one, what the catalog says now. */
  function reasonsFor(id: string): IneligiblePinnedCocktail["reasons"] {
    if (saved.draft.pinned.includes(id)) return saved.ineligible.find((item) => item.cocktailId === id)?.reasons ?? [];
    const item = byId.get(id);
    if (!item) return [];
    return [
      ...(item.isMakeable ? [] : (["NOT_MAKEABLE"] as const)),
      ...(item.heroPhoto ? [] : (["NO_HERO_PHOTO"] as const)),
    ];
  }

  const drop = (event: DragEvent, index: number) => {
    const id = dragged.current;
    dragged.current = null;
    if (!id) return;
    event.preventDefault();
    move(id, index, nameOf(id, catalog, saved.ineligible));
  };

  return (
    <section aria-labelledby="pinned-heading" className={cardClass}>
      <h2 id="pinned-heading" ref={heading} tabIndex={-1} className="text-lg font-semibold">
        Pinned rotation order
      </h2>
      <p className="text-sm text-neutral-400">
        {draft.pinned.length ? "Pinned cocktails lead every rotation. Drag them or use the buttons." : "No pinned cocktails."}
      </p>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {draft.pinned.length > 0 && (
        <ol aria-label="Pinned cocktails" className="space-y-2">
          {draft.pinned.map((id, index) => {
            const name = nameOf(id, catalog, saved.ineligible);
            const error = fieldErrors[cocktailKey(id)];
            return (
              <li
                key={id}
                data-testid="pinned-item"
                draggable
                onDragStart={(event) => {
                  dragged.current = id;
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", name);
                }}
                onDragOver={(event) => dragged.current && event.preventDefault()}
                onDrop={(event) => drop(event, index)}
                onDragEnd={() => (dragged.current = null)}
                className="cursor-grab space-y-2 rounded-lg border border-neutral-700 bg-neutral-900 p-3"
              >
                <div className="flex items-center gap-3">
                  <span className="shrink-0 text-sm font-semibold text-neutral-400">{index + 1}.</span>
                  <Thumb cocktail={byId.get(id)} />
                  <bdi className="min-w-0 flex-1 font-medium wrap-anywhere">{name}</bdi>
                </div>
                {reasonsFor(id).length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {reasonsFor(id).map((reason) => (
                      <span key={reason} className={amberPill}>
                        {REASONS[reason]}
                      </span>
                    ))}
                  </div>
                )}
                {error && <p className={errorClass}>{error}</p>}
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    ref={register(`up:${id}`)}
                    aria-label={`Move ${name} up`}
                    className={pinButton}
                    disabled={index === 0}
                    onClick={() => {
                      focusNext.current = [`up:${id}`, `down:${id}`];
                      move(id, index - 1, name);
                    }}
                  >
                    ↑ Up
                  </button>
                  <button
                    type="button"
                    ref={register(`down:${id}`)}
                    aria-label={`Move ${name} down`}
                    className={pinButton}
                    disabled={index === draft.pinned.length - 1}
                    onClick={() => {
                      focusNext.current = [`down:${id}`, `up:${id}`];
                      move(id, index + 1, name);
                    }}
                  >
                    ↓ Down
                  </button>
                  <button
                    type="button"
                    ref={register(`unpin:${id}`)}
                    aria-label={`Unpin ${name}`}
                    className={pinButton}
                    onClick={() => {
                      const neighbor = draft.pinned[index + 1] ?? draft.pinned[index - 1];
                      focusNext.current = neighbor ? [`unpin:${neighbor}`] : [];
                      onChange((current) => setOverride(current, id, "default"));
                      setAnnouncement(`${name} unpinned.`);
                    }}
                  >
                    Unpin
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function Overrides({
  draft,
  catalog,
  catalogError,
  fieldErrors,
  onRetry,
  onChange,
}: {
  draft: Draft;
  catalog: CocktailCard[] | null;
  catalogError: string | null;
  fieldErrors: Record<string, string>;
  onRetry: () => void;
  onChange: Edit;
}) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLocaleLowerCase();
  const shown = catalog?.filter((item) => item.name.toLocaleLowerCase().includes(needle));
  const heading = useRef<HTMLHeadingElement>(null);
  // Excluded ids with no row below. Without a catalog, or when the last catalog read failed and left
  // a stale one, only a failed save can say which of them are gone.
  const catalogIds = catalog && new Set(catalog.map((item) => item.id));
  const missing = draft.excluded.filter(
    (id) => !catalogIds?.has(id) && ((catalogIds && !catalogError) || Boolean(fieldErrors[cocktailKey(id)])),
  );

  return (
    <section aria-labelledby="overrides-heading" className={cardClass}>
      <h2 id="overrides-heading" ref={heading} tabIndex={-1} className="text-lg font-semibold">
        Cocktail overrides
      </h2>
      {catalogError && (
        <div role="alert" className="space-y-2">
          <p className={errorClass}>Could not load the whole cocktail list. {catalogError}</p>
          <button type="button" className={buttonSecondary} onClick={onRetry}>
            Retry cocktail list
          </button>
        </div>
      )}
      {!catalog && !catalogError && <p role="status">Loading cocktails…</p>}
      {/* Outside the search, which must not hide what blocks a save. */}
      {missing.length > 0 && (
        <div className={`${panel} border-amber-500`}>
          <p className="text-sm text-amber-300">
            Still excluded, but not found. Anything listed here may have been deleted.
          </p>
          <ul aria-label="Missing excluded cocktails" className="divide-y divide-neutral-800">
            {missing.map((id, index) => {
              const error = fieldErrors[cocktailKey(id)];
              return (
                <li key={id} data-testid="missing-excluded-row" className="space-y-2 py-2">
                  <div className="flex items-center gap-3">
                    <p className="min-w-0 flex-1 font-medium wrap-anywhere">{nameOf(id, catalog)}</p>
                    <button
                      type="button"
                      className={buttonSecondary}
                      aria-label={`Remove missing cocktail ${index + 1} of ${missing.length}`}
                      onClick={() => {
                        // This button goes away with its row.
                        heading.current?.focus();
                        onChange((current) => setOverride(current, id, "default"));
                      }}
                    >
                      Remove
                    </button>
                  </div>
                  {error && <p className={errorClass}>{error}</p>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {shown && (
        <>
          <label className="block space-y-1 text-sm">
            <span>Search cocktails</span>
            <input
              type="search"
              className={inputClass}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              // Enter in a search box must not save the form.
              onKeyDown={(event) => event.key === "Enter" && event.preventDefault()}
            />
          </label>
          {shown.length === 0 && (
            <p className="text-sm text-neutral-400">{needle ? "No cocktails match." : "No cocktails yet."}</p>
          )}
          <ul aria-label="Cocktail overrides" className="divide-y divide-neutral-800">
            {shown.map((item) => {
              const value = overrideOf(draft, item.id);
              const error = fieldErrors[cocktailKey(item.id)];
              return (
                <li key={item.id} data-testid="override-row" className="space-y-2 py-3">
                  <div className="flex items-center gap-3">
                    <Thumb cocktail={item} />
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium wrap-anywhere">
                        <bdi>{item.name}</bdi>
                      </p>
                      <p className="flex flex-wrap gap-2">
                        <span className={item.isMakeable ? `${pill} border-emerald-500 text-emerald-300` : amberPill}>
                          {item.isMakeable ? "Makeable" : "Missing ingredients"}
                        </span>
                        {item.photoCount === 0 && <span className={amberPill}>No cover photo</span>}
                      </p>
                    </div>
                  </div>
                  <div role="radiogroup" aria-label={`Override for ${item.name}`} className="grid grid-cols-3 gap-1">
                    {OVERRIDES.map(([option, label]) => (
                      <label
                        key={option}
                        className={`relative flex min-h-[44px] items-center justify-center rounded-lg border text-sm font-medium has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-amber-300 ${
                          value === option ? "border-amber-400 bg-amber-400 text-neutral-950" : "border-neutral-600"
                        }`}
                      >
                        <input
                          type="radio"
                          name={`override-${item.id}`}
                          className="absolute -inset-px h-[calc(100%+2px)] w-[calc(100%+2px)] cursor-pointer opacity-0"
                          checked={value === option}
                          onChange={() => onChange((current) => setOverride(current, item.id, option))}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  {error && <p className={errorClass}>{error}</p>}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

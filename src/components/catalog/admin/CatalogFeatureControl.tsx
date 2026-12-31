"use client";

// The Co-Host "Featured on menu" summary bar, and the Sheet that picks the Cocktail of the week.
import { useCallback, useEffect, useRef, useState } from "react";

import { useHydrated } from "@/components/access/ui";
import {
  Badge,
  Button,
  errorTextClass,
  type FocusRef,
  inputFieldClass,
  Sheet,
  Skeleton,
  surfaceCardClass,
  Switch,
  textClass,
  useToast,
} from "@/components/ui";
import type { CatalogFeatureSettings, FeaturedCocktail } from "@/modules/catalog/feature-service";
import type { CocktailCard } from "@/modules/catalog/read-service";

import { describe } from "./api";
import { type Call, isSignedOut } from "./shared";

const ENDPOINT = "/api/v1/catalog/feature";
const MAX_NOTE_LENGTH = 120;
const PICKER_PAGE = 100;

/** The saved settings, shared by the bar and its Sheet. They outlive the bar, which the editor hides. */
export function useCatalogFeature(initial: CatalogFeatureSettings | undefined, call: Call) {
  const [feature, setFeature] = useState(initial);
  const [failed, setFailed] = useState(false);
  // Page props can be old: Back reuses them. Editing waits for a read made by this mount.
  const [current, setCurrent] = useState(false);
  // A read that answers after a later read or save is out of date.
  const latest = useRef(0);

  const read = useCallback(() => {
    const mine = ++latest.current;
    void call<CatalogFeatureSettings>(ENDPOINT).then((result) => {
      if (mine !== latest.current) return;
      setFailed(!result.ok);
      setCurrent(result.ok);
      if (result.ok) setFeature(result.data);
    });
  }, [call]);

  const refresh = useCallback(() => {
    setCurrent(false);
    read();
  }, [read]);

  const saved = useCallback((next: CatalogFeatureSettings) => {
    latest.current++;
    setFailed(false);
    setCurrent(true);
    setFeature(next);
  }, []);

  useEffect(read, [read]);

  return { feature, failed, current, refresh, saved };
}

export function CatalogFeatureControl({
  state,
  call,
}: {
  state: ReturnType<typeof useCatalogFeature>;
  call: Call;
}) {
  const { feature, failed, current, refresh, saved } = state;
  const hydrated = useHydrated();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  const featured = feature?.featuredCocktail ?? null;
  const shelf = `Auto favourites: ${feature?.showFavouritesShelf ? "On" : "Off"}`;

  return (
    <section aria-label="Featured on menu" className={`space-y-2 ${surfaceCardClass}`}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="rounded-full border border-accent/65 bg-accent/15 px-2.5 py-0.5 text-xs font-medium text-ink">
          Featured on menu
        </h2>
        {/* Not `disabled` while reading: a closing Sheet must still be able to give this focus. */}
        {feature && (
          <Button
            ref={trigger}
            className="shrink-0 aria-disabled:opacity-50"
            disabled={!hydrated}
            aria-disabled={!current || undefined}
            onClick={() => current && setOpen(true)}
          >
            {featured ? "Change" : "Pick drink"}
          </Button>
        )}
      </div>
      {failed && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className={errorTextClass}>
            Couldn’t load the latest featured drink.
          </p>
          <Button onClick={refresh}>Try again</Button>
        </div>
      )}
      {!feature && !failed && (
        <div aria-busy="true">
          <p role="status" className="sr-only">
            Loading the featured drink…
          </p>
          <Skeleton className="h-5 w-3/4" />
        </div>
      )}
      {featured ? (
        <div className="space-y-1">
          <p className={`break-words ${textClass.heading}`}>{featured.name}</p>
          {feature?.featuredNote && <p className="break-words text-sm">{feature.featuredNote}</p>}
          {!featured.isMakeable && (
            <Badge tone="warn" className="rounded-lg!">
              Not tonight · Out of stock — hidden from guests until restocked
            </Badge>
          )}
          <p className="text-sm text-ink-muted">
            {featured.isPinnedFirstOnTv && "Pinned #1 on TV · "}
            {shelf}
          </p>
        </div>
      ) : (
        feature && <p className="text-sm text-ink-muted">No Cocktail of the week set · {shelf}</p>
      )}
      {open && feature && (
        <FeatureSheet
          feature={feature}
          call={call}
          returnFocusRef={trigger}
          onClose={(saveFailed) => {
            setOpen(false);
            // A save that reported failure may still have been stored.
            if (saveFailed) refresh();
          }}
          onSaved={(next) => {
            saved(next);
            // The dialog is above the toast, so it has to close first.
            setOpen(false);
            toast.show({ message: "Featured on menu saved." });
          }}
        />
      )}
    </section>
  );
}

type Selection = Pick<FeaturedCocktail, "id" | "name" | "hasHeroPhoto" | "isPinnedFirstOnTv">;

function FeatureSheet({
  feature,
  call,
  returnFocusRef,
  onClose,
  onSaved,
}: {
  feature: CatalogFeatureSettings;
  call: Call;
  returnFocusRef: FocusRef;
  onClose: (saveFailed: boolean) => void;
  onSaved: (next: CatalogFeatureSettings) => void;
}) {
  const savedNote = feature.featuredNote ?? "";
  const [selected, setSelected] = useState<Selection | null>(feature.featuredCocktail);
  const [note, setNote] = useState(savedNote);
  const [pin, setPin] = useState(false);
  const [shelf, setShelf] = useState(feature.showFavouritesShelf);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const saveFailed = useRef(false);

  const canPin = selected?.hasHeroPhoto === true;
  const pinHelp = !canPin
    ? "Requires a Hero Photo for TV"
    : selected.isPinnedFirstOnTv
      ? "Already pinned #1 on TV"
      : "Moves this drink to the front of the TV pins";

  const pick = (card: CocktailCard) => {
    if (card.id === selected?.id) return;
    const current = card.id === feature.featuredCocktailId ? feature.featuredCocktail : null;
    setSelected(current ?? { id: card.id, name: card.name, hasHeroPhoto: card.heroPhoto !== null, isPinnedFirstOnTv: false });
    // The saved note describes the saved drink; anything typed here is kept.
    if (current && note === "") setNote(savedNote);
    else if (!current && note === savedNote) setNote("");
    setPin(false);
    setError(null);
  };

  async function save() {
    setBusy(true);
    setError(null);
    const result = await call<CatalogFeatureSettings>(ENDPOINT, "PUT", {
      featuredCocktailId: selected?.id ?? null,
      featuredNote: (selected && note.trim()) || null,
      showFavouritesShelf: shelf,
      pinFirstOnTv: canPin && pin,
    });
    if (result.ok) return onSaved(result.data);
    // A refused sign-in stored nothing, so there is nothing to re-read.
    saveFailed.current ||= !isSignedOut(result) && result.code !== "FORBIDDEN_COHOST_REQUIRED";
    setBusy(false);
    setError(isSignedOut(result) ? "Your session expired. Close this and sign in again." : describe(result));
  }

  return (
    <Sheet
      title="Featured on menu"
      onDismiss={() => onClose(saveFailed.current)}
      dismissable={!busy}
      returnFocusRef={returnFocusRef}
    >
      <p className="break-words text-sm">
        <span className="text-ink-muted">Cocktail of the week: </span>
        <span className="font-semibold">{selected?.name ?? "None"}</span>
      </p>
      <CocktailPicker call={call} selectedId={selected?.id ?? null} onPick={pick} searchRef={search} disabled={busy} />
      <div className="space-y-1">
        <label className="block space-y-1 text-sm">
          <span className="block text-ink-muted">Short host note (optional)</span>
          <input
            className={`${inputFieldClass} scroll-mb-24 disabled:opacity-50`}
            maxLength={MAX_NOTE_LENGTH}
            disabled={!selected || busy}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <p className="flex justify-between gap-2 text-xs text-ink-muted">
          <span>{!selected && "Pick a drink to add a note."}</span>
          <span className="shrink-0 tabular-nums">
            {note.length} / {MAX_NOTE_LENGTH}
          </span>
        </p>
      </div>
      <div>
        <Switch
          checked={canPin && pin}
          onChange={setPin}
          disabled={!canPin || busy}
          label="Also pin #1 on TV"
          showLabel
          aria-describedby="feature-pin-help"
          className="w-full scroll-mb-24 justify-between!"
        />
        <p id="feature-pin-help" className="text-xs text-ink-muted">
          {pinHelp}
        </p>
      </div>
      <Switch
        checked={shelf}
        onChange={setShelf}
        disabled={busy}
        label="Show auto Favourites shelf"
        showLabel
        className="w-full scroll-mb-24 justify-between!"
      />
      <div className="sticky bottom-0 -mx-4 -mb-4! space-y-2 border-t border-border-subtle bg-surface px-4 py-3">
        {error && (
          <p role="alert" className={errorTextClass}>
            {error}
          </p>
        )}
        <div className="flex justify-between gap-2">
          <Button
            disabled={!selected || busy}
            onClick={() => {
              setSelected(null);
              setNote("");
              setPin(false);
              setError(null);
              // Clear is now disabled, which would drop focus out of the Sheet.
              search.current?.focus();
            }}
          >
            Clear
          </Button>
          <Button variant="primary" pending={busy} pendingLabel="Saving…" onClick={() => void save()}>
            Save
          </Button>
        </div>
      </div>
    </Sheet>
  );
}

function CocktailPicker({
  call,
  selectedId,
  onPick,
  searchRef,
  disabled,
}: {
  call: Call;
  selectedId: string | null;
  onPick: (card: CocktailCard) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  disabled: boolean;
}) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState({ q: "", offset: 0, attempt: 0 });
  const [list, setList] = useState<{ items: CocktailCard[]; hasMore: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const load = useCallback((next: { q: string; offset: number; attempt: number }) => {
    setLoading(true);
    setFailed(false);
    setQuery(next);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      const q = text.trim();
      if (q === query.q) return;
      load({ q, offset: 0, attempt: 0 });
    }, 200);
    return () => clearTimeout(timer);
  }, [text, query.q, load]);

  useEffect(() => {
    let stale = false;
    const params = new URLSearchParams({
      makeableOnly: "false",
      limit: String(PICKER_PAGE),
      offset: String(query.offset),
      ...(query.q ? { q: query.q } : {}),
    });
    void call<{ items: CocktailCard[]; pagination: { hasMore: boolean } }>(`/api/v1/cocktails?${params}`).then(
      (result) => {
        if (stale) return;
        setLoading(false);
        if (!result.ok) return setFailed(true);
        const { items, pagination } = result.data;
        setList((current) => {
          const kept = query.offset > 0 && current ? current.items : [];
          // A cocktail added or renamed meanwhile shifts the pages, which can repeat one.
          const seen = new Set(kept.map((item) => item.id));
          return { items: [...kept, ...items.filter((item) => !seen.has(item.id))], hasMore: pagination.hasMore };
        });
      },
    );
    return () => {
      stale = true;
    };
  }, [call, query]);

  return (
    <div className="space-y-2">
      <input
        ref={searchRef}
        type="search"
        aria-label="Find a cocktail"
        placeholder="Find a cocktail"
        maxLength={100}
        className={inputFieldClass}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <div
        role="group"
        aria-label="Cocktail choices"
        aria-busy={loading || undefined}
        className="max-h-52 space-y-1 overflow-y-auto p-1"
      >
        {list?.items.map((card) => (
          <button
            key={card.id}
            type="button"
            aria-pressed={card.id === selectedId}
            disabled={disabled}
            className={`flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg border px-3 py-1 text-left text-sm focus-visible:outline-2 focus-visible:outline-accent ${
              card.id === selectedId ? "border-accent bg-accent/15 font-semibold" : "border-transparent hover:bg-surface-raised"
            }`}
            onClick={() => onPick(card)}
          >
            <span className="min-w-0 break-words">{card.name}</span>
            <span className="shrink-0 text-right text-xs font-medium text-ink-muted">
              {[!card.isMakeable && "Not tonight", !card.heroPhoto && "No photo"].filter(Boolean).join(" · ")}
            </span>
          </button>
        ))}
        {!list && loading && <p className="text-sm text-ink-muted">Loading cocktails…</p>}
        {list?.items.length === 0 && !loading && <p className="text-sm text-ink-muted">No cocktails found.</p>}
        {list?.hasMore && !failed && (
          <Button
            className="w-full"
            pending={loading}
            onClick={() => load({ ...query, offset: query.offset + PICKER_PAGE })}
          >
            Show more
          </Button>
        )}
      </div>
      {failed && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className={errorTextClass}>
            The cocktails could not be loaded.
          </p>
          <Button onClick={() => load({ ...query, attempt: query.attempt + 1 })}>Try again</Button>
        </div>
      )}
    </div>
  );
}

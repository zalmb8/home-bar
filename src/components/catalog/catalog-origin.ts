// Whether the history entry behind a Cocktail Detail page is the catalog, so that going back keeps
// its filters, sort and scroll position (#238).

// Only for browsers without the Navigation API: set in the state of a history entry that a card
// opened.
const STATE_KEY = "hbFromCatalog";

interface HistoryEntries {
  currentEntry: { index: number } | null;
  entries(): { url: string | null }[];
}

const historyEntries = () => (window as { navigation?: HistoryEntries }).navigation;

/** The detail path of the card just tapped. It survives a client-side navigation and nothing else. */
let tapped: string | null = null;

// Back or Forward before the page arrived cancels the tap, and may show an older entry of that page.
const forgetTap = () => {
  tapped = null;
};

export function markCardTap(path: string) {
  tapped = path;
  window.addEventListener("popstate", forgetTap, { once: true });
}

/** Called when a detail page mounts, to tie a card tap to the history entry it opened. */
export function recordArrival(path: string) {
  const fromCard = tapped === path;
  forgetTap();
  window.removeEventListener("popstate", forgetTap);
  if (!fromCard) return;
  try {
    // Next's own state is kept. Should it drop the mark later, the back link goes to "/".
    window.history.replaceState({ ...window.history.state, [STATE_KEY]: true }, "");
  } catch {
    // Safari limits how often the state may be replaced: the back link goes to "/".
  }
}

export function previousEntryIsCatalog(): boolean {
  const navigation = historyEntries();
  if (navigation?.currentEntry) {
    // Holds only the unbroken run of same-origin entries, so a sign-in round trip is never crossed.
    const previous = navigation.entries()[navigation.currentEntry.index - 1];
    return Boolean(previous?.url) && new URL(previous!.url!).pathname === "/";
  }
  // A redirect or another visit to the same Cocktail is a new entry, without the mark.
  return window.history.state?.[STATE_KEY] === true;
}

/** A click the browser would follow in this tab, as opposed to opening a new tab or window. */
export const isPlainClick = (event: {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

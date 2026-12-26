// Whether the history entry behind a Cocktail Detail page is the catalog, so that going back keeps
// its filters, sort and scroll position (#238).

// Only for browsers without the Navigation API: the history length at which a detail page was
// reached from a card.
const KEY_PREFIX = "hb_from_catalog:";

interface HistoryEntries {
  currentEntry: { index: number } | null;
  entries(): { url: string | null }[];
}

const historyEntries = () => (window as { navigation?: HistoryEntries }).navigation;

/** The detail path of the card just tapped. It survives a client-side navigation and nothing else. */
let tapped: string | null = null;

export function markCardTap(path: string) {
  tapped = path;
}

/** Called when a detail page mounts, to tie a card tap to the history entry it opened. */
export function recordArrival(path: string) {
  const fromCard = tapped === path;
  tapped = null;
  if (!fromCard) return;
  try {
    sessionStorage.setItem(KEY_PREFIX + path, String(window.history.length));
  } catch {
    // Blocked storage: the back link goes to "/".
  }
}

export function previousEntryIsCatalog(path: string): boolean {
  const navigation = historyEntries();
  if (navigation?.currentEntry) {
    // Holds only the unbroken run of same-origin entries, so a sign-in round trip is never crossed.
    const previous = navigation.entries()[navigation.currentEntry.index - 1];
    return Boolean(previous?.url) && new URL(previous!.url!).pathname === "/";
  }
  try {
    // A redirect or another visit to the same Cocktail is a new, longer history.
    return sessionStorage.getItem(KEY_PREFIX + path) === String(window.history.length);
  } catch {
    return false;
  }
}

/** A click the browser would follow in this tab, as opposed to opening a new tab or window. */
export const isPlainClick = (event: {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

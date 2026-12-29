// Pure display formatting. Month names are spelled out here, not taken from `Intl`, so the server
// and every browser print the same text.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// A server clock a little ahead of the viewer's must not turn a new item into a date.
const CLOCK_SKEW = 5 * MINUTE;

const pad = (value: number) => String(value).padStart(2, "0");

const localParts = (date: Date) => ({
  day: date.getDate(),
  month: MONTHS[date.getMonth()],
  year: date.getFullYear(),
  time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
});

const utcParts = (date: Date) => ({
  day: date.getUTCDate(),
  month: MONTHS[date.getUTCMonth()],
  year: date.getUTCFullYear(),
  time: `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`,
});

/**
 * For Guests. Without `now` it gives the UTC date, which is the same on the server and on the first
 * client render: pass `now` only after hydration. With it, the last 24 hours read as relative time
 * and anything else as a local short date, with the year only when it is not the current one.
 * An unreadable timestamp is returned as it is.
 */
export function formatGuestDate(iso: string, now?: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  if (!now) {
    const { day, month, year } = utcParts(date);
    return `${day} ${month} ${year}`;
  }
  const age = now.getTime() - date.getTime();
  if (age >= -CLOCK_SKEW && age < DAY) {
    if (age < MINUTE) return "just now";
    if (age < HOUR) return `${Math.floor(age / MINUTE)} min ago`;
    return `${Math.floor(age / HOUR)} h ago`;
  }
  const { day, month, year } = localParts(date);
  return year === now.getFullYear() ? `${day} ${month}` : `${day} ${month} ${year}`;
}

/** For hosts, in the viewer's time zone: use only after hydration. */
export function formatHostDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const { day, month, year, time } = localParts(date);
  return `${day} ${month} ${year}, ${time}`;
}

/** What to render until `formatHostDateTime` can be used. */
export function formatUtcDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const { day, month, year, time } = utcParts(date);
  return `${day} ${month} ${year}, ${time} UTC`;
}

/** Always one decimal, so `5` reads `5.0`. */
export const formatRatingValue = (average: number) => average.toFixed(1);

/**
 * "Couldn't <action>." plus the next step. `detail` is shown as given, so pass only text that is safe
 * to show: auth and House Code failures stay vague (docs/security.md).
 */
export function describeActionError(action: string, detail?: string): string {
  return `Couldn’t ${action}. ${detail?.trim() || "Please try again."}`;
}

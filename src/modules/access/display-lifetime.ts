// Server-side limits of a paired display session, independent of the cookie's Max-Age.
const DAY_MS = 86_400_000;

export const DISPLAY_IDLE_MS = 30 * DAY_MS;
/** Counted from pairing. Check-Ins do not extend it. */
export const DISPLAY_MAX_MS = 365 * DAY_MS;

export function isDisplayExpired(display: { createdAt: Date; lastCheckInAt: Date | null }, now: Date): boolean {
  const seen = display.lastCheckInAt ?? display.createdAt;
  return (
    now.getTime() - seen.getTime() > DISPLAY_IDLE_MS || now.getTime() - display.createdAt.getTime() > DISPLAY_MAX_MS
  );
}

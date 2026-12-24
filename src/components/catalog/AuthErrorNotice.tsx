import { signInHref } from "@/components/access/format";

import { noticeClass, textLink } from "./styles";

const MESSAGES = new Map([
  ["cancelled", "Sign-in was cancelled."],
  ["expired", "Sign-in took too long and expired."],
  ["failed", "Sign-in failed."],
  ["unavailable", "Google sign-in is unavailable right now."],
]);

/** Non-blocking `?authError=` notice. `canRetry` offers Google sign-in back to `returnTo`. */
export function AuthErrorNotice({
  code,
  returnTo,
  canRetry,
}: {
  code: string | string[] | undefined;
  returnTo: string;
  canRetry: boolean;
}) {
  const message = typeof code === "string" ? MESSAGES.get(code) : undefined;
  if (!message) return null;
  return (
    <div role="status" className={`${noticeClass} flex flex-wrap items-center justify-between gap-2`}>
      <p>{message}</p>
      {canRetry && (
        // signInHref strips authError, so a successful retry does not show this again.
        <a href={signInHref(returnTo)} className={textLink}>
          Try again
        </a>
      )}
    </div>
  );
}

"use client";

import { useState } from "react";

import { initialsOf } from "@/components/access/format";
import { useHydrated } from "@/components/access/ui";

// Spelled out so that Tailwind sees each class.
const COLORS = [
  "bg-accent/25",
  "bg-accent-2/25",
  "bg-ready/25",
  "bg-danger/25",
  "bg-border-control/60",
  "bg-surface-pressed",
];
const box = "h-10 w-10 shrink-0 rounded-full";

const colorOf = (name: string) =>
  COLORS[Array.from(name).reduce((sum, char) => sum + char.codePointAt(0)!, 0) % COLORS.length];

/**
 * Decorative: the display name is always shown beside it. `avatarUrl` is the gated media route or
 * null. The image mounts only after hydration, so that no load failure can precede `onError`.
 */
export function ReviewerAvatar({ avatarUrl, displayName }: { avatarUrl: string | null; displayName: string }) {
  const hydrated = useHydrated();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (!hydrated || avatarUrl === null || failedUrl === avatarUrl) {
    return (
      <span
        aria-hidden="true"
        data-testid="avatar-initials"
        className={`${box} inline-flex items-center justify-center overflow-hidden text-sm font-semibold text-ink [unicode-bidi:isolate] ${colorOf(displayName)}`}
      >
        {/* Format characters, bidi overrides among them, are not initials. */}
        {initialsOf(displayName.replace(/\p{Cf}/gu, ""))}
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative (ADR-003)
    <img
      src={avatarUrl}
      alt=""
      width={40}
      height={40}
      loading="lazy"
      decoding="async"
      onError={() => setFailedUrl(avatarUrl)}
      className={`${box} object-cover`}
    />
  );
}

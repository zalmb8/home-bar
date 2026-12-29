// No hooks and no "use client", so Server and Client Components can both use it.
// The interactive controls take handlers, so only a Client Component can render those.
import Link from "next/link";
import type { ComponentProps } from "react";

const join = (...classes: (string | undefined)[]) => classes.filter(Boolean).join(" ");

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const disabledLook = "disabled:pointer-events-none disabled:opacity-50";

export type SwitchProps = Omit<ComponentProps<"button">, "onChange" | "onClick" | "children"> & {
  checked: boolean;
  onChange: (next: boolean) => void;
  pending?: boolean;
  /** Names the switch; hidden unless `showLabel`. */
  label?: string;
  showLabel?: boolean;
  /** For a switch inside a row that is itself clickable. */
  stopPropagation?: boolean;
};

export function Switch({
  checked,
  onChange,
  disabled,
  pending = false,
  label,
  showLabel = false,
  stopPropagation = false,
  className,
  ...props
}: SwitchProps) {
  const inactive = disabled || pending;
  return (
    <button
      aria-label={showLabel ? undefined : label}
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-busy={pending || undefined}
      disabled={inactive}
      className={join(
        "inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-2 rounded-full text-sm text-ink",
        focusRing,
        "disabled:opacity-50",
        className,
      )}
      onClick={(event) => {
        if (stopPropagation) event.stopPropagation();
        if (!inactive) onChange(!checked);
      }}
    >
      {showLabel && label && <span className="pointer-events-none">{label}</span>}
      {/* No pointer events, so a tap on a disabled switch never reaches a clickable row. */}
      <span
        aria-hidden="true"
        className={join(
          "pointer-events-none flex h-7 w-[46px] shrink-0 items-center rounded-full border p-[3px]",
          "transition-colors duration-(--duration-press) ease-standard",
          checked ? "border-ready bg-ready" : "border-border-control bg-surface-raised",
        )}
      >
        <span
          className={join(
            "h-5 w-5 rounded-full transition-transform duration-(--duration-press) ease-standard",
            checked ? "translate-x-[18px] bg-bg" : "translate-x-0 bg-ink-muted",
          )}
        />
      </span>
    </button>
  );
}

const segmentedTrack = "flex gap-1 rounded-xl border border-border-subtle bg-surface p-1";

/** The look of one segment. Selected is raised with an accent ring, never the solid accent fill. */
export function segmentedItemClasses(selected: boolean): string {
  return join(
    "inline-flex min-h-[44px] flex-1 items-center justify-center rounded-lg border px-3 py-1 text-center text-sm font-medium",
    "transition-colors duration-(--duration-press) ease-standard",
    focusRing,
    disabledLook,
    selected ? "border-accent/65 bg-surface-raised text-ink" : "border-transparent text-ink-muted hover:text-ink",
  );
}

export type SegmentedControlProps<T extends string> = {
  ariaLabel: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
};

export function SegmentedControl<T extends string>({
  ariaLabel,
  options,
  value,
  onChange,
  disabled,
  className,
}: SegmentedControlProps<T>) {
  return (
    <div role="group" aria-label={ariaLabel} className={join(segmentedTrack, className)}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          disabled={disabled}
          className={segmentedItemClasses(option.value === value)}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export type SegmentedNavProps = {
  ariaLabel: string;
  options: readonly {
    href: string;
    label: string;
    current: boolean;
    onClick?: ComponentProps<typeof Link>["onClick"];
  }[];
  replace?: boolean;
  scroll?: boolean;
  className?: string;
};

/** A SegmentedControl whose choices live in the URL. */
export function SegmentedNav({ ariaLabel, options, replace = true, scroll = false, className }: SegmentedNavProps) {
  return (
    <nav aria-label={ariaLabel} className={join(segmentedTrack, className)}>
      {options.map((option, index) => (
        // Keyed by position: labels carry live counts and hrefs carry the filters.
        <Link
          key={index}
          href={option.href}
          prefetch={false}
          replace={replace}
          scroll={scroll}
          onClick={option.onClick}
          aria-current={option.current ? "true" : undefined}
          className={segmentedItemClasses(option.current)}
        >
          {option.label}
        </Link>
      ))}
    </nav>
  );
}

/** The look of a Chip, for anything else that filters. */
export function chipClasses(selected: boolean): string {
  return join(
    "inline-flex min-h-[44px] min-w-[44px] max-w-full items-center justify-center gap-1.5 rounded-full border px-3 py-1",
    "text-center text-sm wrap-anywhere",
    "transition-[background-color,border-color,scale] duration-(--duration-press) ease-standard active:scale-[0.97]",
    focusRing,
    disabledLook,
    selected ? "border-accent bg-accent/15 font-semibold text-ink" : "border-border-control text-ink hover:bg-surface-raised",
  );
}

export type ChipProps = ComponentProps<"button"> & { selected: boolean };

export function Chip({ selected, className, type = "button", ...props }: ChipProps) {
  return <button {...props} type={type} aria-pressed={selected} className={join(chipClasses(selected), className)} />;
}

export type ChipLinkProps = ComponentProps<typeof Link> & { selected: boolean };

export function ChipLink({ selected, className, prefetch = false, ...props }: ChipLinkProps) {
  return (
    <Link
      {...props}
      prefetch={prefetch}
      aria-current={selected ? "true" : undefined}
      className={join(chipClasses(selected), className)}
    />
  );
}

export type BadgeTone = "neutral" | "ready" | "warn" | "danger";

const tones: Record<BadgeTone, string> = {
  neutral: "border-border-subtle bg-surface-raised text-ink-muted",
  ready: "border-ready-border bg-ready-tint text-ready",
  warn: "border-warn-border bg-warn-tint text-accent-2",
  danger: "border-danger-border bg-danger/12 text-danger",
};

export function badgeClasses(tone: BadgeTone = "neutral"): string {
  return join(
    "inline-flex max-w-full items-center rounded-full border px-2.5 py-0.5 text-xs font-medium wrap-anywhere",
    tones[tone],
  );
}

export type BadgeProps = ComponentProps<"span"> & { tone?: BadgeTone };

export function Badge({ tone, className, ...props }: BadgeProps) {
  return <span {...props} className={join(badgeClasses(tone), className)} />;
}

/** The one loading placeholder; give it a size with `className`. */
export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={join("animate-pulse rounded-lg bg-surface-raised motion-reduce:animate-none", className)}
    />
  );
}

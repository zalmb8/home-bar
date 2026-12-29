// No hooks and no "use client", so Server and Client Components can both use it.
import type { ComponentProps } from "react";

import { SpinnerIcon } from "./icons";

export type ButtonVariant = "primary" | "secondary" | "danger" | "danger-solid" | "ghost";
export type ButtonSize = "md" | "sm";

const base =
  "inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-2 rounded-lg text-center font-medium " +
  "transition-[background-color,filter,scale] duration-(--duration-press) ease-standard active:scale-[0.98] " +
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
  "disabled:pointer-events-none disabled:opacity-50";

const variants: Record<ButtonVariant, string> = {
  primary: "bg-accent text-accent-ink hover:bg-accent-hover active:bg-accent-active",
  secondary: "border border-border-control text-ink hover:bg-surface-raised active:bg-surface-pressed",
  danger: "border border-danger-border text-danger hover:bg-danger/10 active:bg-danger/20",
  // `brightness` dims the label with the fill, so --color-danger-solid (#c93030) has headroom above 4.5:1.
  "danger-solid": "bg-danger-solid text-danger-ink hover:brightness-95 active:brightness-85",
  ghost: "text-ink hover:bg-surface-raised active:bg-surface-pressed",
};

const sizes: Record<ButtonSize, string> = {
  md: "px-4 py-2 text-sm",
  sm: "px-3 py-1 text-xs",
};

/** The look of a Button, for a `<Link>` or `<a>`. */
export function buttonClasses({
  variant = "secondary",
  size = "md",
}: { variant?: ButtonVariant; size?: ButtonSize } = {}): string {
  return `${base} ${variants[variant]} ${sizes[size]}`;
}

export type ButtonProps = ComponentProps<"button"> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  pending?: boolean;
  /** Replaces the children while pending. */
  pendingLabel?: string;
};

export function Button({
  variant,
  size,
  pending = false,
  pendingLabel,
  className,
  disabled,
  type = "button",
  children,
  ...props
}: ButtonProps) {
  const classes = buttonClasses({ variant, size });
  return (
    <button
      {...props}
      type={type}
      className={className ? `${classes} ${className}` : classes}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
    >
      {pending && <SpinnerIcon />}
      {pending ? (pendingLabel ?? children) : children}
    </button>
  );
}

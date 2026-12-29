"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";

import { errorTextClass, inputFieldClass } from "@/components/ui";

export const fieldClass = (invalid: boolean) =>
  invalid ? inputFieldClass.replace("border-border-control", "border-danger-border") : inputFieldClass;

export interface ControlProps {
  id?: string;
  className: string;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
}

/** A labelled control whose error is highlighted on the control and read out with it. */
export function RecipeField({
  id,
  label,
  error,
  children,
}: {
  id?: string;
  label: string;
  error?: string;
  children: (control: ControlProps) => ReactNode;
}) {
  const errorId = useId();
  return (
    <div className="min-w-0 space-y-1">
      <label className="block space-y-1 text-sm">
        <span className="block text-ink-muted">{label}</span>
        {children({
          id,
          className: fieldClass(!!error),
          "aria-invalid": error ? true : undefined,
          "aria-describedby": error ? errorId : undefined,
        })}
      </label>
      {error && (
        <p id={errorId} className={errorTextClass}>
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Focus for the first control of a Sheet step. A frame late, because the dialog is not open yet when
 * its first step mounts, and so the Sheet still records the right trigger to return to.
 */
export function useStepFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      // Someone already in a field stays there.
      if (!document.activeElement?.matches("input, textarea, select")) ref.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return ref;
}

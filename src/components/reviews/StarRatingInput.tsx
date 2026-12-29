"use client";

import { useRef, type KeyboardEvent, type PointerEvent } from "react";

import { StarIcon } from "@/components/ui";

import { ratingAtPosition, ratingValueText, tapRating } from "./text";

const STARS = [1, 2, 3, 4, 5];
/** Pointer travel, in px, before a press counts as a slide instead of a tap. */
const DRAG_THRESHOLD = 6;

/**
 * Five stars for taps and slides, under a transparent native range that carries the name, value and
 * keyboard behaviour. Tapping works without dragging (WCAG 2.5.7).
 */
export function StarRatingInput({
  value,
  onChange,
  disabled,
  describedBy,
}: {
  value: number | null;
  onChange: (rating: number) => void;
  disabled: boolean;
  describedBy?: string;
}) {
  const press = useRef<{ id: number; x: number; y: number } | null>(null);
  const dragged = useRef(false);

  function change(next: number) {
    if (next !== value) onChange(next);
  }

  function onPointerDown(event: PointerEvent) {
    // Cleared here, not on click: a touch slide may end without any click to consume it.
    dragged.current = false;
    if (disabled || !event.isPrimary || event.button !== 0) return;
    press.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const start = press.current;
    if (!start || start.id !== event.pointerId) return;
    // The button was released somewhere that sent no pointerup here.
    if (event.buttons === 0) return release();
    if (!dragged.current) {
      const across = Math.abs(event.clientX - start.x);
      if (across < DRAG_THRESHOLD || across < Math.abs(event.clientY - start.y)) return;
      dragged.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const box = event.currentTarget.getBoundingClientRect();
    change(ratingAtPosition(event.clientX - box.left, box.width));
  }

  function release() {
    press.current = null;
  }

  // With no rating the range rests on 1, where Home and the arrows toward it would change nothing.
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Enter") return event.preventDefault();
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const towardRest = ["Home", "PageDown", "ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp"];
    if (value !== null || !towardRest.includes(event.key)) return;
    event.preventDefault();
    onChange(1);
  }

  return (
    <div
      data-testid="star-track"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={release}
      onPointerCancel={release}
      onClickCapture={(event) => {
        if (!dragged.current) return;
        dragged.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
      className="relative flex w-fit touch-pan-y select-none rounded-lg has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-accent"
    >
      {STARS.map((star) => {
        const fill = value === null ? 0 : value - star + 1;
        return (
          <button
            key={star}
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            data-star={star}
            data-fill={fill >= 1 ? "full" : fill > 0 ? "half" : "empty"}
            disabled={disabled}
            // A hidden control must not take focus.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => change(tapRating(value, star))}
            className="inline-flex h-12 w-11 items-center justify-center text-3xl disabled:opacity-50"
          >
            <span className="relative flex">
              <StarIcon fill="none" strokeWidth={1.5} className="text-border-control" />
              {fill > 0 && (
                <StarIcon
                  strokeWidth={1.5}
                  className={`absolute inset-0 text-accent-2 ${fill < 1 ? "[clip-path:inset(0_50%_0_0)]" : ""}`}
                />
              )}
            </span>
          </button>
        );
      })}
      <input
        type="range"
        min={1}
        max={5}
        step={0.5}
        value={value ?? 1}
        disabled={disabled}
        aria-label="Rating"
        aria-valuetext={ratingValueText(value)}
        aria-describedby={describedBy}
        onChange={(event) => onChange(Number(event.target.value))}
        onKeyDown={onKeyDown}
        className="pointer-events-none absolute inset-0 m-0 h-full w-full opacity-0"
      />
    </div>
  );
}

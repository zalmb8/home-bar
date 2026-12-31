"use client";

// The fanned teaser above the House Code form (#385). Decorative: nothing in it is a control.
import { useEffect, useRef } from "react";

import type { GateTeaser } from "@/components/catalog/types";

import { TeaserFace, useGateTransition } from "./GateTransitionProvider";

// Centre, left, right. The outer offsets keep every rotated corner inside a 360px screen.
const PLACES = [
  { side: undefined, rotate: 0, className: "z-20 -translate-x-1/2 -translate-y-1/2" },
  {
    side: "left",
    rotate: -12,
    className:
      "z-10 -translate-x-[calc(50%+84px)] -translate-y-[calc(50%-12px)] -rotate-12 sm:-translate-x-[calc(50%+86px)]",
  },
  {
    side: "right",
    rotate: 12,
    className:
      "z-10 -translate-x-[calc(50%-84px)] -translate-y-[calc(50%-12px)] rotate-12 sm:-translate-x-[calc(50%-86px)]",
  },
] as const;

export function GateFanShowcase({ teaser }: { teaser: GateTeaser }) {
  const { registerFan, isGathering } = useGateTransition();
  const elements = useRef(new Map<string, HTMLElement>());
  const failed = useRef(new Set<string>());

  useEffect(
    () =>
      registerFan({
        mode: teaser.mode,
        items: () =>
          teaser.cards.flatMap((card, index) => {
            const element = elements.current.get(card.id);
            const { rotate } = PLACES[index]!;
            return element ? [{ card, element, rotate, failed: failed.current.has(card.id) }] : [];
          }),
      }),
    [teaser, registerFan],
  );

  return (
    <ul
      aria-label="Tonight's drinks"
      data-testid="gate-fan"
      className={`relative h-[204px] w-full shrink-0 sm:h-[232px] ${isGathering ? "opacity-0" : ""}`}
    >
      {teaser.cards.map((card, index) => (
        <li
          key={card.id}
          ref={(element) => {
            if (element) elements.current.set(card.id, element);
            else elements.current.delete(card.id);
          }}
          className={`absolute top-1/2 left-1/2 h-[160px] w-[124px] sm:h-[188px] sm:w-[138px] ${PLACES[index]!.className}`}
        >
          <TeaserFace card={card} highlighted={index === 0} side={PLACES[index]!.side} onFail={() => failed.current.add(card.id)} />
        </li>
      ))}
    </ul>
  );
}

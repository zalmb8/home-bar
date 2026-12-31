"use client";

// The "Gather & Deal" unlock transition (#385). It lives in the root layout, so the flight overlay
// survives the client navigation from /gate to /.
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { GlassPlaceholder } from "@/components/catalog/CocktailCard";
import type { GateTeaser, GateTeaserCard } from "@/components/catalog/types";

const VALIDATE_MS = 160;
const GATHER_MS = 240;
const DEAL_MS = 440;
const STAGGER_MS = 70;
/** How long a slow destination photo may hold back the handoff. */
const DECODE_WAIT_MS = 200;
const SETTLE_MS = 900;
/** From the start of Gather: the overlay never outlives this unless the deal has begun. */
const SAFETY_MS = 1_500;

export interface GateFan {
  mode: GateTeaser["mode"];
  /** In teaser order, so the first is the centre card. */
  items: () => { card: GateTeaserCard; element: HTMLElement; rotate: number; failed: boolean }[];
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  rotate: number;
}

interface Flight {
  mode: GateTeaser["mode"];
  cards: { card: GateTeaserCard; from: Box; failed: boolean }[];
}

type Phase = "idle" | "validating" | "gathering" | "dealing" | "settling";

interface Transition {
  phase: Phase;
  flight: Flight | null;
  registerFan: (fan: GateFan) => () => void;
  registerSlot: (cardId: string, element: HTMLElement) => () => void;
  unlockWithTransition: (navigate: () => void) => void;
  cancel: () => void;
}

/** The centre card covers part of each side card, so their names keep to the outer edge. */
export type FanSide = "left" | "right";
const SIDES = [undefined, "left", "right"] as const;
const SIDE_NAME = {
  left: "max-w-[80px] self-start px-1 py-2 text-left",
  right: "max-w-[80px] self-end px-1 py-2 text-right",
};

const noop = () => {};
const TransitionContext = createContext<Transition>({
  phase: "idle",
  flight: null,
  registerFan: () => noop,
  registerSlot: () => noop,
  unlockWithTransition: (navigate) => navigate(),
  cancel: noop,
});

/** True while the overlay owns the cards. */
const inFlight = (phase: Phase) => phase === "gathering" || phase === "dealing";

export function useGateTransition() {
  const { phase, registerFan, unlockWithTransition } = useContext(TransitionContext);
  return {
    registerFan,
    unlockWithTransition,
    isValidated: phase !== "idle",
    isGathering: inFlight(phase) || phase === "settling",
  };
}

export function GateTransitionProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [phase, setPhase] = useState<Phase>("idle");
  const [flight, setFlight] = useState<Flight | null>(null);
  const [stacked, setStacked] = useState(false);
  const [targets, setTargets] = useState<Record<string, Box> | null>(null);

  // Timers and callbacks read these, so they never act on a stale render.
  const run = useRef({
    phase: "idle" as Phase,
    flight: null as Flight | null,
    gathered: false,
    timers: [] as ReturnType<typeof setTimeout>[],
    safety: undefined as ReturnType<typeof setTimeout> | undefined,
    frame: 0,
    generation: 0,
  });
  const fan = useRef<GateFan | null>(null);
  const slots = useRef(new Map<string, HTMLElement>());

  const enter = useCallback((next: Phase) => {
    run.current.phase = next;
    setPhase(next);
  }, []);

  const later = useCallback((ms: number, task: () => void) => {
    const timer = setTimeout(task, ms);
    run.current.timers.push(timer);
    return timer;
  }, []);

  const clearPending = useCallback(() => {
    const current = run.current;
    current.generation += 1;
    current.timers.forEach(clearTimeout);
    current.timers = [];
    cancelAnimationFrame(current.frame);
    current.frame = 0;
  }, []);

  const cancel = useCallback(() => {
    if (run.current.phase === "idle") return;
    clearPending();
    run.current.flight = null;
    run.current.gathered = false;
    setFlight(null);
    setTargets(null);
    setStacked(false);
    enter("idle");
  }, [clearPending, enter]);

  /** After two frames, so the newly committed layout and the scroll to the top have settled. */
  const nextFrame = useCallback((task: () => void) => {
    cancelAnimationFrame(run.current.frame);
    run.current.frame = requestAnimationFrame(() => {
      run.current.frame = requestAnimationFrame(task);
    });
  }, []);

  const deal = useCallback(() => {
    const current = run.current;
    const cards = current.flight?.cards ?? [];
    const found = cards.flatMap(({ card }) => {
      const element = slots.current.get(card.id);
      return element ? [{ id: card.id, element }] : [];
    });
    if (current.phase !== "gathering") return;
    // The page shows other drinks than the gate did.
    if (found.length === 0) return cancel();

    clearTimeout(current.safety);
    enter("dealing");
    setTargets(
      Object.fromEntries(
        found.map(({ id, element }) => {
          const { left, top, width, height } = element.getBoundingClientRect();
          return [id, { x: left + width / 2, y: top + height / 2, width, height, rotate: 0 }];
        }),
      ),
    );

    const images = found.flatMap(({ element }) => [...element.querySelectorAll("img")]);
    const decoded = Promise.all(
      images.map((image) => {
        image.loading = "eager";
        return image.decode().catch(noop);
      }),
    );
    const duration = DEAL_MS + STAGGER_MS * (cards.length - 1);
    const { generation } = current;
    later(duration, () => {
      void Promise.race([decoded, new Promise((resolve) => later(DECODE_WAIT_MS, () => resolve(undefined)))]).then(() => {
        if (run.current.generation !== generation) return;
        clearPending();
        enter("settling");
        later(SETTLE_MS, cancel);
      });
    });
    // Should the handoff above never run.
    later(duration + DECODE_WAIT_MS + 400, cancel);
  }, [cancel, clearPending, enter, later]);

  const scheduleDeal = useCallback(() => {
    const current = run.current;
    if (current.phase !== "gathering" || !current.gathered || slots.current.size === 0) return;
    nextFrame(deal);
  }, [deal, nextFrame]);

  const registerFan = useCallback((next: GateFan) => {
    fan.current = next;
    return () => {
      if (fan.current === next) fan.current = null;
    };
  }, []);

  const registerSlot = useCallback(
    (cardId: string, element: HTMLElement) => {
      slots.current.set(cardId, element);
      scheduleDeal();
      return () => {
        if (slots.current.get(cardId) === element) slots.current.delete(cardId);
      };
    },
    [scheduleDeal],
  );

  const unlockWithTransition = useCallback(
    (navigate: () => void) => {
      const source = fan.current;
      if (!source || source.items().length === 0 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        return navigate();
      }
      clearPending();
      enter("validating");
      later(VALIDATE_MS, () => {
        const next: Flight = {
          mode: source.mode,
          cards: source.items().map(({ card, element, rotate, failed }) => {
            // Rotation keeps the centre, and the offset sizes are the card's own, unrotated.
            const { left, top, width, height } = element.getBoundingClientRect();
            const from = { x: left + width / 2, y: top + height / 2, width: element.offsetWidth, height: element.offsetHeight, rotate };
            return { card, from, failed };
          }),
        };
        // The fan can unmount during the validate beat.
        if (next.cards.length === 0) {
          cancel();
          return navigate();
        }
        run.current.flight = next;
        run.current.gathered = false;
        setFlight(next);
        enter("gathering");
        nextFrame(() => setStacked(true));
        later(GATHER_MS, () => {
          run.current.gathered = true;
          scheduleDeal();
        });
        run.current.safety = later(SAFETY_MS, cancel);
        navigate();
      });
    },
    [cancel, clearPending, enter, later, nextFrame, scheduleDeal],
  );

  useEffect(() => {
    if (pathname !== "/gate" && pathname !== "/") cancel();
  }, [pathname, cancel]);
  useEffect(() => clearPending, [clearPending]);

  const value = useMemo(
    () => ({ phase, flight, registerFan, registerSlot, unlockWithTransition, cancel }),
    [phase, flight, registerFan, registerSlot, unlockWithTransition, cancel],
  );

  return (
    <TransitionContext.Provider value={value}>
      {children}
      {flight && inFlight(phase) && <FlightOverlay flight={flight} stacked={stacked} targets={targets} />}
    </TransitionContext.Provider>
  );
}

function FlightOverlay({ flight, stacked, targets }: { flight: Flight; stacked: boolean; targets: Record<string, Box> | null }) {
  const centre = flight.cards[0]!.from;
  return (
    // Centred like the gate until the cards head for the left-aligned catalog.
    <div
      aria-hidden="true"
      data-testid="gate-transition-overlay"
      className={`pointer-events-none fixed inset-0 z-50 overflow-hidden ${targets ? "" : "text-center"}`}
    >
      {flight.cards.map(({ card, from, failed }, index) => {
        const target = targets?.[card.id];
        const box = target ?? (stacked ? { ...centre, y: centre.y + index * 3, rotate: 0 } : from);
        const style: CSSProperties = {
          width: box.width,
          height: box.height,
          transform: `translate(${box.x - box.width / 2}px, ${box.y - box.height / 2}px) rotate(${box.rotate}deg)`,
          zIndex: flight.cards.length - index,
          // A drink with no slot on the page fades where it is.
          opacity: targets && !target ? 0 : 1,
          transitionProperty: "transform, width, height, opacity",
          transitionDuration: `${targets ? DEAL_MS : GATHER_MS}ms`,
          transitionTimingFunction: targets ? "cubic-bezier(0.22, 1.18, 0.36, 1)" : "var(--ease-standard)",
          transitionDelay: `${targets ? index * STAGGER_MS : 0}ms`,
        };
        return (
          <div key={card.id} style={style} className="absolute top-0 left-0">
            <TeaserFace
              card={card}
              highlighted={index === 0}
              failed={failed}
              side={stacked || targets ? undefined : SIDES[index]}
              wide={flight.mode === "spotlight" && Boolean(target)}
            />
          </div>
        );
      })}
    </div>
  );
}

/**
 * One teaser card, filling its parent: the picture or the tinted panel, then the name. A photo that
 * fails is replaced by the panel and never requested again.
 */
export function TeaserFace({
  card,
  highlighted,
  failed = false,
  wide = false,
  side,
  onFail,
}: {
  card: GateTeaserCard;
  highlighted: boolean;
  failed?: boolean;
  wide?: boolean;
  side?: FanSide;
  onFail?: () => void;
}) {
  const [errored, setErrored] = useState(false);
  const photo = failed || errored ? null : card.heroPhoto;
  const fail = () => {
    setErrored(true);
    onFail?.();
  };
  return (
    <div
      className={`flex h-full w-full overflow-hidden rounded-xl border bg-surface shadow-lg shadow-bg/70 ${wide ? "flex-row" : "flex-col"} ${highlighted ? "border-accent/65" : "border-border-subtle"}`}
    >
      <div className={`relative min-h-0 min-w-0 bg-bg ${wide ? "w-28 shrink-0 sm:w-40" : "flex-1"}`}>
        <div className="absolute inset-0">
          {photo ? (
            // eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative (ADR-003)
            <img
              // An error before hydration fires no event, so a broken image is also caught on mount.
              ref={(image) => {
                if (image?.complete && image.naturalWidth === 0) fail();
              }}
              src={photo.previewUrl}
              width={photo.width}
              height={photo.height}
              alt={photo.altText ?? ""}
              onError={fail}
              className="h-full w-full object-cover"
            />
          ) : (
            <GlassPlaceholder name={null} baseSpirit={card.featured ? null : card.baseSpirit} compact />
          )}
        </div>
        {card.featured && (
          <span className="absolute top-1 left-1/2 -translate-x-1/2 rounded-full border border-accent/65 bg-bg/90 px-1.5 py-0.5 text-xs font-medium whitespace-nowrap text-accent-2">
            Drink of the week
          </span>
        )}
      </div>
      {/* The padding sits outside the clamp, or a third line would show through it. */}
      <div className={`min-w-0 ${wide ? "flex-1 self-center p-2" : `shrink-0 ${side ? SIDE_NAME[side] : "p-2"}`}`}>
        <p className="line-clamp-2 text-xs leading-snug font-semibold wrap-anywhere">{card.name}</p>
      </div>
    </div>
  );
}

/** A place on `/` that a flying card can land in. Untouched unless a transition is running. */
export function GateLandingSlot({
  cardId,
  as: Element = "div",
  className = "",
  children,
}: {
  cardId: string;
  as?: "div" | "li";
  className?: string;
  children: ReactNode;
}) {
  const { phase, flight, registerSlot } = useContext(TransitionContext);
  const ref = useCallback((element: HTMLElement | null) => (element ? registerSlot(cardId, element) : undefined), [cardId, registerSlot]);
  const card = flight?.cards.find((item) => item.card.id === cardId)?.card;
  let effect = "";
  if (inFlight(phase)) effect = "opacity-0";
  else if (phase === "settling") {
    if (!card) effect = "gate-rise";
    else if (card.featured) effect = "gate-shimmer overflow-hidden rounded-xl";
  }
  return (
    <Element ref={ref as never} className={`${className} ${effect}`}>
      {children}
    </Element>
  );
}

/** What sits below the featured block: it arrives after the cards, during a transition only. */
export function GateLandingRest({ children }: { children: ReactNode }) {
  const { phase } = useContext(TransitionContext);
  const effect = inFlight(phase) ? "opacity-0" : phase === "settling" ? "gate-rise" : "";
  return <div className={`space-y-3 ${effect}`}>{children}</div>;
}

/** `/` has no featured block to deal into. */
export function GateLandingMiss() {
  const { cancel } = useContext(TransitionContext);
  useEffect(() => cancel(), [cancel]);
  return null;
}

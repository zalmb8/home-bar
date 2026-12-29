import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  Button,
  buttonClasses,
  describeActionError,
  formatGuestDate,
  formatHostDateTime,
  formatRatingValue,
  formatUtcDateTime,
  type ButtonSize,
  type ButtonVariant,
} from "@/components/ui";

const VARIANTS: ButtonVariant[] = ["primary", "secondary", "danger", "danger-solid", "ghost"];
const SIZES: ButtonSize[] = ["md", "sm"];

describe("buttonClasses", () => {
  it("keeps the touch target, pressed feedback and focus ring in every variant and size", () => {
    for (const variant of VARIANTS) {
      for (const size of SIZES) {
        const classes = buttonClasses({ variant, size }).split(" ");
        expect(classes).toEqual(
          expect.arrayContaining(["min-h-[44px]", "min-w-[44px]", "focus-visible:outline-2", "active:scale-[0.98]"]),
        );
        expect(classes.some((name) => name.startsWith("active:bg-") || name.startsWith("active:brightness-"))).toBe(true);
      }
    }
  });

  it("is secondary and md by default, and fills only the primary and solid danger buttons", () => {
    expect(buttonClasses()).toBe(buttonClasses({ variant: "secondary", size: "md" }));
    const filled = VARIANTS.filter((variant) => / bg-(accent|danger-solid) /.test(buttonClasses({ variant })));
    expect(filled).toEqual(["primary", "danger-solid"]);
  });
});

describe("Button", () => {
  it("is a plain button by default", () => {
    const html = renderToStaticMarkup(createElement(Button, null, "Save"));
    expect(html).toContain('type="button"');
    expect(html).not.toContain("aria-busy");
    expect(html).not.toContain("disabled=");
  });

  it("is busy, disabled and relabelled while pending", () => {
    const html = renderToStaticMarkup(createElement(Button, { pending: true, pendingLabel: "Saving…" }, "Save"));
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('disabled=""');
    expect(html).toContain("animate-spin");
    expect(html).toContain("Saving…</button>");
  });
});

describe("dates", () => {
  // Built from local parts, so these hold in any time zone.
  const now = new Date(2026, 11, 29, 12, 0);
  const before = (ms: number) => new Date(now.getTime() - ms).toISOString();

  it("reads the last 24 hours as relative time", () => {
    expect(formatGuestDate(before(30_000), now)).toBe("just now");
    expect(formatGuestDate(before(-60_000), now)).toBe("just now");
    expect(formatGuestDate(before(5 * 60_000), now)).toBe("5 min ago");
    expect(formatGuestDate(before(23.9 * 3_600_000), now)).toBe("23 h ago");
  });

  it("reads anything else as a short date, with the year only when it differs", () => {
    expect(formatGuestDate(new Date(2026, 11, 25, 9).toISOString(), now)).toBe("25 Dec");
    expect(formatGuestDate(new Date(2025, 11, 25, 9).toISOString(), now)).toBe("25 Dec 2025");
    expect(formatGuestDate(before(24 * 3_600_000), now)).toBe("28 Dec");
    expect(formatGuestDate(before(-3_600_000), now)).toBe("29 Dec");
  });

  it("gives the UTC date until the clock is passed in", () => {
    expect(formatGuestDate("2026-12-25T23:30:00.000Z")).toBe("25 Dec 2026");
  });

  it("shows hosts the date and time without seconds", () => {
    expect(formatHostDateTime(new Date(2026, 0, 5, 7, 4, 59).toISOString())).toBe("5 Jan 2026, 07:04");
    expect(formatUtcDateTime("2026-09-05T07:04:59.000Z")).toBe("5 Sep 2026, 07:04 UTC");
  });

  it("returns an unreadable timestamp unchanged", () => {
    for (const format of [formatGuestDate, formatHostDateTime, formatUtcDateTime]) {
      expect(format("nope")).toBe("nope");
    }
  });
});

describe("formatRatingValue", () => {
  it("always has one decimal", () => {
    expect([5, 4.25, 3.96].map(formatRatingValue)).toEqual(["5.0", "4.3", "4.0"]);
  });
});

describe("describeActionError", () => {
  it("names what failed and the next step", () => {
    expect(describeActionError("save the bottle")).toBe("Couldn’t save the bottle. Please try again.");
    expect(describeActionError("save the bottle", " ")).toBe("Couldn’t save the bottle. Please try again.");
    expect(describeActionError("sign out", "Check your connection.")).toBe(
      "Couldn’t sign out. Check your connection.",
    );
  });
});

describe("design tokens", () => {
  const css = readFileSync(new URL("../../src/app/globals.css", import.meta.url), "utf8");

  it.each([
    ["--color-bg", "#1a1210"],
    ["--color-surface", "#30221c"],
    ["--color-surface-raised", "#3d2c24"],
    ["--color-surface-pressed", "#46332a"],
    ["--color-ink", "#f7e6d8"],
    ["--color-ink-muted", "#c2a898"],
    ["--color-border-subtle", "#4a362d"],
    ["--color-border-control", "#856758"],
    ["--color-accent", "#ff9a5c"],
    ["--color-accent-2", "#ffd27a"],
    ["--color-ready", "#5ee38e"],
    ["--color-warn-border", "#a8823b"],
    ["--color-danger", "#ff7b7b"],
    ["--duration-press", "120ms"],
    ["--duration-overlay", "160ms"],
    ["--ease-standard", "cubic-bezier(0.2, 0, 0, 1)"],
  ])("defines %s", (name, value) => {
    expect(css).toContain(`${name}: ${value};`);
  });

  it("guards reduced motion and styles scrollbars", () => {
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("scrollbar-color:");
  });

  it("is what the body uses", () => {
    const layout = readFileSync(new URL("../../src/app/layout.tsx", import.meta.url), "utf8");
    expect(layout).toContain("bg-bg text-ink");
  });
});

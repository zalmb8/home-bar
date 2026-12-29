import Link from "next/link";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  Badge,
  badgeClasses,
  Chip,
  chipClasses,
  ChipLink,
  SegmentedControl,
  segmentedItemClasses,
  SegmentedNav,
  Skeleton,
  Switch,
  type BadgeTone,
  type SwitchProps,
} from "@/components/ui/Controls";

type ClickProps = { onClick: (event?: unknown) => void };

const count = (html: string, text: string) => html.split(text).length - 1;

describe("Switch", () => {
  const render = (props: Partial<SwitchProps> = {}) =>
    renderToStaticMarkup(createElement(Switch, { checked: false, onChange: () => {}, label: "In stock", ...props }));

  // Hook-free, so it can be called directly to reach its click handler without a DOM.
  function click(props: Partial<SwitchProps> = {}) {
    const onChange = vi.fn();
    const stopPropagation = vi.fn();
    const element = Switch({ checked: false, onChange, ...props }) as ReactElement<ClickProps>;
    element.props.onClick({ stopPropagation });
    return { onChange, stopPropagation };
  }

  it("is a named switch button with a 44px target and a focus ring", () => {
    const html = render();
    for (const text of ['type="button"', 'role="switch"', 'aria-checked="false"', 'aria-label="In stock"']) {
      expect(html).toContain(text);
    }
    for (const name of ["min-h-[44px]", "min-w-[44px]", "focus-visible:outline-accent"]) {
      expect(html).toContain(name);
    }
    expect(html).not.toContain("disabled=");
    expect(html).not.toContain("aria-busy");
  });

  it("colours the track and moves the knob by state", () => {
    const off = render();
    expect(off).toContain("border-border-control bg-surface-raised");
    expect(off).toContain("translate-x-0 bg-ink-muted");

    const on = render({ checked: true });
    expect(on).toContain('aria-checked="true"');
    expect(on).toContain("border-ready bg-ready");
    expect(on).toContain("translate-x-[18px] bg-bg");
  });

  it("can show its label, which then names it", () => {
    const html = render({ showLabel: true });
    expect(html).toContain(">In stock</span>");
    expect(html).not.toContain("aria-label");
  });

  it("keeps an aria-label passed directly", () => {
    expect(render({ label: undefined, "aria-label": "Visible to guests" })).toContain('aria-label="Visible to guests"');
  });

  it("asks for the opposite state", () => {
    expect(click().onChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(click({ checked: true }).onChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("stops propagation only when asked", () => {
    expect(click().stopPropagation).not.toHaveBeenCalled();
    expect(click({ stopPropagation: true }).stopPropagation).toHaveBeenCalledOnce();
  });

  it.each([{ disabled: true }, { pending: true }])("is disabled and inert with %o", (props) => {
    expect(render(props)).toContain('disabled=""');
    expect(click(props).onChange).not.toHaveBeenCalled();
  });

  it("is busy while pending, and its track never takes the tap", () => {
    const html = render({ pending: true });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("pointer-events-none flex h-7");
  });
});

describe("segmented controls", () => {
  const options = [
    { value: "a", label: "Makeable" },
    { value: "b", label: "All" },
  ] as const;
  const links = [
    { href: "/", label: "Makeable", current: true },
    { href: "/?makeableOnly=false", label: "All", current: false },
  ];

  it("never uses a solid accent fill", () => {
    for (const selected of [true, false]) {
      expect(segmentedItemClasses(selected)).not.toMatch(/(^|[\s:])bg-accent(?![-\w])/);
    }
    expect(segmentedItemClasses(true)).toContain("border-accent/65 bg-surface-raised text-ink");
    expect(segmentedItemClasses(false)).toContain("border-transparent text-ink-muted hover:text-ink");
    expect(segmentedItemClasses(false).split(" ")).toEqual(
      expect.arrayContaining(["min-h-[44px]", "flex-1", "focus-visible:outline-accent"]),
    );
  });

  it("is a labelled group of pressed buttons", () => {
    const html = renderToStaticMarkup(
      createElement(SegmentedControl, { ariaLabel: "Availability", options, value: "a", onChange: () => {} }),
    );
    expect(html).toContain('role="group" aria-label="Availability"');
    expect(count(html, 'type="button"')).toBe(2);
    expect(count(html, 'aria-pressed="true"')).toBe(1);
    expect(count(html, 'aria-pressed="false"')).toBe(1);
  });

  it("reports the tapped value", () => {
    const onChange = vi.fn();
    const group = SegmentedControl({ ariaLabel: "Availability", options, value: "a", onChange }) as ReactElement<{
      children: ReactElement<ClickProps>[];
    }>;
    group.props.children[1]!.props.onClick();
    expect(onChange).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("disables every button, and looks it, only when asked", () => {
    const render = (disabled?: boolean) =>
      renderToStaticMarkup(
        createElement(SegmentedControl, { ariaLabel: "Lifetime", options, value: "a", onChange: () => {}, disabled }),
      );
    expect(count(render(true), 'disabled=""')).toBe(2);
    expect(render()).not.toContain('disabled=""');
    expect(segmentedItemClasses(false).split(" ")).toEqual(
      expect.arrayContaining(["disabled:pointer-events-none", "disabled:opacity-50"]),
    );
  });

  it("keys links by position, so a new count or query string keeps the focused link mounted", () => {
    const keys = (options: typeof links) => {
      const nav = SegmentedNav({ ariaLabel: "Availability", options }) as ReactElement<{ children: ReactElement[] }>;
      return nav.props.children.map((link) => link.key);
    };
    const updated = links.map((link) => ({ ...link, href: `${link.href}&q=gin`, label: `${link.label} (3)` }));
    expect(keys(updated)).toEqual(keys(links));
  });

  it("is a labelled nav with one current link", () => {
    const html = renderToStaticMarkup(createElement(SegmentedNav, { ariaLabel: "Availability", options: links }));
    expect(html).toMatch(/^<nav aria-label="Availability"/);
    expect(count(html, "<a ")).toBe(2);
    expect(count(html, 'aria-current="true"')).toBe(1);
    expect(html).toContain('href="/?makeableOnly=false"');
  });

  it("replaces without scrolling or prefetching unless told otherwise", () => {
    const onClick = vi.fn();
    const linkProps = (extra: { replace?: boolean; scroll?: boolean }) => {
      const nav = SegmentedNav({
        ariaLabel: "Availability",
        options: [{ href: "/", label: "Makeable", current: true, onClick }],
        ...extra,
      }) as ReactElement<{ children: ReactElement[] }>;
      const [link] = nav.props.children;
      expect(link?.type).toBe(Link);
      return link?.props;
    };
    expect(linkProps({})).toMatchObject({ replace: true, scroll: false, prefetch: false, onClick });
    expect(linkProps({ replace: false, scroll: true })).toMatchObject({ replace: false, scroll: true });
  });
});

describe("chips", () => {
  it("marks selection with a tint and accent border, not a solid fill", () => {
    expect(chipClasses(true)).toContain("border-accent bg-accent/15 font-semibold text-ink");
    expect(chipClasses(false)).toContain("border-border-control text-ink hover:bg-surface-raised");
    for (const selected of [true, false]) {
      expect(chipClasses(selected).split(" ")).toEqual(
        expect.arrayContaining(["min-h-[44px]", "min-w-[44px]", "rounded-full", "focus-visible:outline-accent"]),
      );
    }
  });

  it("looks disabled when disabled", () => {
    const html = renderToStaticMarkup(createElement(Chip, { selected: false, disabled: true }, "Gin"));
    expect(html).toContain('disabled=""');
    expect(html).toContain("disabled:pointer-events-none disabled:opacity-50");
  });

  it("is a pressed or unpressed button", () => {
    const html = renderToStaticMarkup(createElement(Chip, { selected: true }, "Gin"));
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-pressed="true"');
    expect(renderToStaticMarkup(createElement(Chip, { selected: false }, "Gin"))).toContain('aria-pressed="false"');
  });

  it("is a link that is current only when selected", () => {
    const render = (selected: boolean) =>
      renderToStaticMarkup(createElement(ChipLink, { selected, href: "/?tag=sour" }, "Sour"));
    expect(render(true)).toContain('aria-current="true"');
    expect(render(true)).toContain('href="/?tag=sour"');
    expect(render(false)).not.toContain("aria-current");
  });
});

describe("Badge", () => {
  it.each<[BadgeTone, string]>([
    ["neutral", "border-border-subtle bg-surface-raised text-ink-muted"],
    ["ready", "border-ready-border bg-ready-tint text-ready"],
    ["warn", "border-warn-border bg-warn-tint text-accent-2"],
    ["danger", "border-danger-border bg-danger/12 text-danger"],
  ])("styles the %s tone", (tone, classes) => {
    const html = renderToStaticMarkup(createElement(Badge, { tone }, "Missing"));
    expect(html).toContain(classes);
    expect(html).toContain(">Missing</span>");
  });

  it("is neutral by default, with no status dot", () => {
    expect(badgeClasses()).toBe(badgeClasses("neutral"));
    expect(count(renderToStaticMarkup(createElement(Badge, null, "Draft")), "<span")).toBe(1);
  });
});

describe("Skeleton", () => {
  it("is a hidden pulse that respects reduced motion", () => {
    const html = renderToStaticMarkup(createElement(Skeleton, { className: "h-6" }));
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("animate-pulse rounded-lg bg-surface-raised motion-reduce:animate-none h-6");
  });
});

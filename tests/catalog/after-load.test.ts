import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// There is no DOM here, so the hook is replaced to hand each test the store React would drive.
const hook = vi.hoisted(() => ({
  subscribe: undefined as undefined | ((notify: () => void) => () => void),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (
    subscribe: (notify: () => void) => () => void,
    getSnapshot: () => boolean,
    getServerSnapshot: () => boolean,
  ) => {
    hook.subscribe = subscribe;
    return typeof window === "undefined" ? getServerSnapshot() : getSnapshot();
  },
}));

const child = "photo";

let AfterLoad: (props: { children: ReactNode }) => ReactNode;
let FALLBACK_MS: number;
let page: EventTarget;
let doc: { readyState: DocumentReadyState };

const rendered = () => AfterLoad({ children: child }) === child;

/** Renders one instance and subscribes it, as React does on mount. */
function mount() {
  rendered();
  const notify = vi.fn();
  return { notify, unmount: hook.subscribe!(notify) };
}

function finishLoading() {
  doc.readyState = "complete";
  page.dispatchEvent(new Event("load"));
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  page = new EventTarget();
  vi.spyOn(page, "addEventListener");
  vi.spyOn(page, "removeEventListener");
  doc = { readyState: "interactive" };
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", doc);
  const imported = await import("@/components/catalog/AfterLoad");
  AfterLoad = imported.AfterLoad;
  FALLBACK_MS = imported.AFTER_LOAD_FALLBACK_MS;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("AfterLoad", () => {
  it("renders at once on a loaded document, with no listener or timer", () => {
    doc.readyState = "complete";

    expect(rendered()).toBe(true);
    mount();

    expect(page.addEventListener).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("defers until window load, then clears the fallback timer and listener", () => {
    const { notify } = mount();
    expect(rendered()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    finishLoading();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(rendered()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(page.removeEventListener).toHaveBeenCalledWith("load", expect.any(Function));
  });

  it("renders after the fallback delay when window load stalls", () => {
    const { notify } = mount();

    vi.advanceTimersByTime(FALLBACK_MS - 1);
    expect(notify).not.toHaveBeenCalled();
    expect(rendered()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(rendered()).toBe(true);
    expect(page.removeEventListener).toHaveBeenCalledWith("load", expect.any(Function));

    // A late load must not notify a second time.
    finishLoading();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("shares one listener and timer across instances until the last one unmounts", () => {
    const first = mount();
    const second = mount();
    expect(page.addEventListener).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    first.unmount();
    expect(page.removeEventListener).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(FALLBACK_MS);
    expect(first.notify).not.toHaveBeenCalled();
    expect(second.notify).toHaveBeenCalledTimes(1);
  });

  it("removes the listener and timer when unmounted before either fires", () => {
    const { notify, unmount } = mount();

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(page.removeEventListener).toHaveBeenCalledWith("load", expect.any(Function));

    finishLoading();
    vi.advanceTimersByTime(FALLBACK_MS);
    expect(notify).not.toHaveBeenCalled();
  });

  it("waits again after a remount that follows an early unmount", () => {
    mount().unmount();
    const { notify } = mount();

    vi.advanceTimersByTime(FALLBACK_MS);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("server-renders the children inside noscript", () => {
    vi.unstubAllGlobals();

    expect(renderToStaticMarkup(createElement(AfterLoad, null, child))).toBe(`<noscript>${child}</noscript>`);
  });
});

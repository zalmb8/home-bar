import { act, createElement, useEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToastProvider, useToast, type ToastOptions } from "@/components/ui/Toast";

// The unit project has no DOM and this repo adds no DOM library, so this is the little of one that
// React needs to mount the real provider and deliver events to it.
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attributes = new Map<string, string>();
  listeners: Array<{ type: string; listener: (event: unknown) => void; capture: boolean }> = [];
  style = {};
  namespaceURI = "http://www.w3.org/1999/xhtml";
  nodeValue = "";
  ownerDocument!: FakeDocument;

  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }
  appendChild(child: FakeNode) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  contains(other: FakeNode | null): boolean {
    return other === this || this.childNodes.some((child) => child.contains(other));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    this.listeners.push({ type, listener, capture });
  }
  removeEventListener() {}
  all(): FakeNode[] {
    return [this, ...this.childNodes.flatMap((child) => child.all())];
  }
}

class FakeDocument extends FakeNode {
  activeElement: FakeNode | null = null;
  documentElement: FakeNode;
  defaultView: unknown;
  constructor() {
    super(9, "#document");
    this.ownerDocument = this;
    this.documentElement = this.createElement("html");
  }
  createElement(name: string) {
    const node = new FakeNode(1, name.toUpperCase());
    node.ownerDocument = this;
    return node;
  }
  createElementNS(namespace: string, name: string) {
    const node = new FakeNode(1, name);
    node.ownerDocument = this;
    node.namespaceURI = namespace;
    return node;
  }
  createTextNode(text: string) {
    const node = new FakeNode(3, "#text");
    node.ownerDocument = this;
    node.nodeValue = text;
    return node;
  }
}

// react-dom looks for a DOM once, at import, so these come before the dynamic import below.
const document_ = new FakeDocument();
const fakeWindow = { document: document_, HTMLIFrameElement: class {}, addEventListener() {}, removeEventListener() {} };
document_.defaultView = fakeWindow;
vi.stubGlobal("window", fakeWindow);
vi.stubGlobal("document", document_);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const { createRoot } = await import("react-dom/client");

let container: FakeNode;
let root: ReturnType<typeof createRoot>;
let toast: ReturnType<typeof useToast>;

function Probe() {
  const api = useToast();
  useEffect(() => {
    toast = api;
  }, [api]);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  container = document_.createElement("div");
  document_.activeElement = null;
  root = createRoot(container as unknown as Element);
  act(() => root.render(createElement(ToastProvider, null, createElement(Probe))));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

const elements = () => container.all().filter((node) => node.nodeType === 1);
const region = (tone: "status" | "alert") =>
  elements().find((node) => node.getAttribute("aria-live") === (tone === "alert" ? "assertive" : "polite"))!;
const roles = () => elements().flatMap((node) => node.getAttribute("role") ?? []);
const buttons = () => elements().filter((node) => node.nodeName === "BUTTON");
const button = (name: string) =>
  buttons().find((node) => (node.getAttribute("aria-label") ?? node.textContent) === name)!;
const card = () => region("status").parentNode!.parentNode!;
const messages = () => [region("status").textContent, region("alert").textContent];

function show(options: ToastOptions) {
  let id = "";
  act(() => {
    id = toast.show(options);
  });
  return id;
}

const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

/** Runs the listeners React put on the container, as a bubbling browser event would. */
function fire(target: FakeNode, type: string, extra: Record<string, unknown> = {}) {
  const event = {
    type,
    target,
    bubbles: true,
    cancelable: true,
    timeStamp: Date.now(),
    preventDefault() {},
    stopPropagation() {},
    ...extra,
  };
  for (const capture of [true, false]) {
    for (const entry of container.listeners) {
      if (entry.type === type && entry.capture === capture) entry.listener(event);
    }
  }
}

const hover = (target: FakeNode) =>
  act(() => fire(target, "pointerover", { relatedTarget: null, pointerType: "mouse" }));
const unhover = (target: FakeNode) =>
  act(() => fire(target, "pointerout", { relatedTarget: null, pointerType: "mouse" }));
const focus = (target: FakeNode) =>
  act(() => {
    document_.activeElement = target;
    fire(target, "focusin", { relatedTarget: null });
  });
const blur = (target: FakeNode, next: FakeNode | null = null) =>
  act(() => {
    document_.activeElement = next;
    fire(target, "focusout", { relatedTarget: next });
  });
const click = (target: FakeNode) =>
  act(async () => fire(target, "click", { button: 0, detail: 1 }));

describe("live regions", () => {
  it("are mounted, empty and unstyled before any toast", () => {
    expect(roles()).toEqual([]);
    for (const role of ["status", "alert"] as const) {
      expect(region(role).getAttribute("aria-atomic")).toBe("true");
    }
    expect(messages()).toEqual(["", ""]);
    expect(buttons()).toEqual([]);
    expect(card().getAttribute("class")).toBe("mx-auto max-w-md");
  });

  it("put status and error messages in their own region, keeping the region nodes", () => {
    const [status, alert] = [region("status"), region("alert")];
    show({ message: "Saved" });
    expect(messages()).toEqual(["Saved", ""]);
    expect(roles()).toEqual(["status"]);
    expect(card().getAttribute("class")).toContain("border-border-control");
    show({ message: "Couldn’t save", tone: "error" });
    expect(messages()).toEqual(["", "Couldn’t save"]);
    expect(roles()).toEqual(["alert"]);
    expect(card().getAttribute("class")).toContain("border-danger-border");
    expect(region("status")).toBe(status);
    expect(region("alert")).toBe(alert);
    act(() => toast.dismiss());
    expect(roles()).toEqual([]);
  });

  it("add a new node when the same message repeats", () => {
    show({ message: "Saved" });
    const first = region("status").firstChild;
    show({ message: "Saved" });
    expect(region("status").firstChild).not.toBe(first);
    expect(messages()).toEqual(["Saved", ""]);
  });
});

describe("timing", () => {
  it.each([
    ["a status toast", { message: "m" }, 5000],
    ["a toast with an action", { message: "m", action: { label: "Undo", onAction: () => {} } }, 8000],
    ["a given duration", { message: "m", durationMs: 1200 }, 1200],
  ] satisfies Array<[string, ToastOptions, number]>)("dismisses %s on time", (_, options, ms) => {
    show(options);
    advance(ms - 1);
    expect(messages()).toEqual(["m", ""]);
    advance(1);
    expect(messages()).toEqual(["", ""]);
  });

  it("keeps errors and null durations until dismissed", () => {
    for (const options of [{ message: "m", tone: "error" }, { message: "m", durationMs: null }] as const) {
      show(options);
      advance(3_600_000);
      expect(card().textContent).toBe("m");
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("gives a replacement its full duration", () => {
    show({ message: "first" });
    advance(4000);
    show({ message: "second" });
    expect(vi.getTimerCount()).toBe(1);
    advance(4999);
    expect(messages()).toEqual(["second", ""]);
    advance(1);
    expect(messages()).toEqual(["", ""]);
  });

  it("pauses while hovered and resumes with the time left", () => {
    show({ message: "m" });
    advance(3000);
    hover(card());
    advance(60_000);
    expect(messages()).toEqual(["m", ""]);
    unhover(card());
    advance(1999);
    expect(messages()).toEqual(["m", ""]);
    advance(1);
    expect(messages()).toEqual(["", ""]);
  });

  it("does not gain time when the clock jumps back before a pause", () => {
    show({ message: "m" });
    advance(3000);
    vi.setSystemTime(Date.now() - 3_600_000);
    hover(card());
    unhover(card());
    advance(5000);
    expect(messages()).toEqual(["", ""]);
  });

  it("pauses while focus is inside, including between its buttons", () => {
    show({ message: "m", action: { label: "Undo", onAction: () => {} } });
    focus(button("Undo"));
    blur(button("Undo"), button("Dismiss notification"));
    advance(60_000);
    expect(messages()).toEqual(["m", ""]);
    blur(button("Dismiss notification"));
    advance(8000);
    expect(messages()).toEqual(["", ""]);
  });

  it("does not stay paused after a focused or hovered toast is dismissed", () => {
    show({ message: "first" });
    hover(card());
    focus(button("Dismiss notification"));
    act(() => toast.dismiss());
    document_.activeElement = null;
    show({ message: "second" });
    advance(5000);
    expect(messages()).toEqual(["", ""]);
  });

  it("leaves no timer behind on unmount", () => {
    show({ message: "m" });
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("dismiss", () => {
  it("works from the button", async () => {
    show({ message: "m", tone: "error" });
    expect(button("Dismiss notification").getAttribute("class")).toContain("min-h-[44px] min-w-[44px]");
    await click(button("Dismiss notification"));
    expect(messages()).toEqual(["", ""]);
  });

  it("ignores the id of a replaced toast", () => {
    const first = show({ message: "first" });
    const second = show({ message: "second" });
    expect(second).not.toBe(first);
    act(() => toast.dismiss(first));
    expect(messages()).toEqual(["second", ""]);
    act(() => toast.dismiss(second));
    expect(messages()).toEqual(["", ""]);
  });
});

describe("action", () => {
  it("runs a synchronous action and dismisses", async () => {
    const onAction = vi.fn();
    show({ message: "Removed", action: { label: "Undo", onAction } });
    await click(button("Undo"));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(messages()).toEqual(["", ""]);
  });

  it("is disabled, runs once and does not time out while an async action is pending", async () => {
    let finish = () => {};
    const onAction = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    show({ message: "Removed", action: { label: "Undo", onAction } });
    const undo = button("Undo");
    await click(undo);
    expect(undo.getAttribute("disabled")).not.toBeNull();
    expect(undo.getAttribute("aria-busy")).toBe("true");
    await click(undo);
    advance(60_000);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(messages()).toEqual(["Removed", ""]);
    await act(async () => finish());
    expect(messages()).toEqual(["", ""]);
  });

  it("leaves a toast shown while the action ran", async () => {
    let finish = () => {};
    show({ message: "first", action: { label: "Undo", onAction: () => new Promise<void>((r) => (finish = r)) } });
    await click(button("Undo"));
    show({ message: "second", action: { label: "Retry", onAction: () => {} } });
    expect(button("Retry").getAttribute("disabled")).toBeNull();
    await act(async () => finish());
    expect(messages()).toEqual(["second", ""]);
  });

  it("gives a replacement toast a new action button, so focus does not carry over", () => {
    const action = { label: "Undo", onAction: () => {} };
    show({ message: "first", action });
    const first = button("Undo");
    focus(first);
    show({ message: "second", action });
    expect(button("Undo")).not.toBe(first);
    expect(card().contains(first)).toBe(false);
    advance(8000);
    expect(messages()).toEqual(["", ""]);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("no"))],
    [
      "throws",
      () => {
        throw new Error("no");
      },
    ],
  ])("dismisses when the action %s", async (_, onAction) => {
    show({ message: "Removed", action: { label: "Undo", onAction } });
    await click(button("Undo"));
    expect(messages()).toEqual(["", ""]);
  });
});

describe("outside a provider", () => {
  it("does nothing", () => {
    const shown = vi.fn();
    function Bare() {
      const api = useToast();
      shown(api.show({ message: "m" }));
      api.dismiss();
      return null;
    }
    expect(renderToStaticMarkup(createElement(Bare))).toBe("");
    expect(shown).toHaveBeenCalledWith("");
  });
});

describe("secondary action", () => {
  const pair = (onSecondary: () => void | Promise<void>, onPrimary: () => void | Promise<void> = () => {}) => ({
    message: "Review hidden",
    action: { label: "Undo", onAction: onPrimary },
    secondaryAction: { label: "Add reason", onAction: onSecondary },
  });

  it("renders beside the action and keeps the action duration, even alone", () => {
    show(pair(() => {}));
    expect(buttons().map((node) => node.getAttribute("aria-label") ?? node.textContent)).toEqual([
      "Add reason",
      "Undo",
      "Dismiss notification",
    ]);
    expect(button("Add reason").getAttribute("class")).toContain("min-h-[44px]");
    show({ message: "m", secondaryAction: { label: "Add reason", onAction: () => {} } });
    advance(7999);
    expect(messages()).toEqual(["m", ""]);
    advance(1);
    expect(messages()).toEqual(["", ""]);
  });

  it("pauses while it runs, blocks the other action, then dismisses", async () => {
    let finish!: () => void;
    const primary = vi.fn();
    const secondary = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    show(pair(secondary, primary));
    await click(button("Add reason"));
    await click(button("Undo"));
    advance(60_000);
    expect(messages()).toEqual(["Review hidden", ""]);
    expect(primary).not.toHaveBeenCalled();
    expect(secondary).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(messages()).toEqual(["", ""]);
  });

  it("swallows a rejection", async () => {
    show(pair(() => Promise.reject(new Error("no"))));
    await click(button("Add reason"));
    expect(messages()).toEqual(["", ""]);
  });
});

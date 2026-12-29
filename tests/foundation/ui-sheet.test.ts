// No DOM here: the behaviour is driven through the controller with a stand-in <dialog>, and the
// markup is rendered to a string.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ConfirmDialog,
  createSheetController,
  Sheet,
  type ConfirmDialogProps,
  type SheetControllerOptions,
  type SheetProps,
} from "@/components/ui/Sheet";

let doc: { activeElement: unknown; body: ReturnType<typeof element>; documentElement: ReturnType<typeof element> };

function element(isConnected = true) {
  const node = {
    isConnected,
    focus: vi.fn(() => {
      doc.activeElement = node;
    }),
  };
  return node;
}

/** Connected, but `focus()` leaves focus where it was: the page itself or a disabled button. */
const unfocusable = () => ({ isConnected: true, focus: vi.fn() });

const ref = (node: ReturnType<typeof element> | null) => ({ current: node as unknown as HTMLElement | null });

function fakeDialog() {
  const dialog = {
    open: false,
    showModal: vi.fn(() => {
      dialog.open = true;
      doc.activeElement = dialog;
    }),
    close: vi.fn(() => {
      dialog.open = false;
    }),
  };
  return dialog;
}

function setup(options: Partial<SheetControllerOptions> = {}) {
  const onDismiss = vi.fn();
  const controller = createSheetController();
  controller.update({ dismissable: true, onDismiss, ...options });
  const dialog = fakeDialog();
  const attach = () => controller.attach(dialog as unknown as HTMLDialogElement);
  const own = { target: dialog as unknown as EventTarget, currentTarget: dialog as unknown as EventTarget };
  const inside = { ...own, target: {} as EventTarget };
  return { controller, dialog, onDismiss, attach, own, inside };
}

const settle = () => Promise.resolve();

beforeEach(() => {
  // Neither takes focus from a script, as in a browser.
  doc = { activeElement: null, body: unfocusable(), documentElement: unfocusable() };
  vi.stubGlobal("document", doc);
});
afterEach(() => vi.unstubAllGlobals());

describe("opening and closing", () => {
  it("opens as a modal once and closes on cleanup without dismissing", () => {
    const { controller, dialog, onDismiss, attach, own } = setup();
    const detach = attach();
    expect(dialog.showModal).toHaveBeenCalledTimes(1);
    detach();
    expect(dialog.close).toHaveBeenCalledTimes(1);
    controller.onClose(own); // The browser's `close` event for our own close().
    expect(onDismiss).not.toHaveBeenCalled();
    expect(dialog.showModal).toHaveBeenCalledTimes(1);
  });

  it("does not close a dialog that is already closed", () => {
    const { dialog, attach } = setup();
    const detach = attach();
    dialog.open = false;
    detach();
    expect(dialog.close).not.toHaveBeenCalled();
  });

  it("ignores the late `close` event and focus restore after a Strict Mode re-run", async () => {
    const trigger = element();
    doc.activeElement = trigger;
    const { controller, onDismiss, attach, own } = setup();
    attach()();
    doc.activeElement = trigger; // Native close() hands focus back synchronously.
    attach();
    controller.onClose(own);
    await settle();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(trigger.focus).not.toHaveBeenCalled();
  });
});

describe("focus restoration", () => {
  async function closeWith(
    trigger: ReturnType<typeof element>,
    options: Partial<SheetControllerOptions>,
    beforeRestore = () => {},
  ) {
    doc.activeElement = trigger;
    const detach = setup(options).attach();
    detach();
    beforeRestore();
    await settle();
  }

  it("returns to the element that had focus on open", async () => {
    const trigger = element();
    const fallback = element();
    await closeWith(trigger, { fallbackFocusRef: ref(fallback) });
    expect(trigger.focus).toHaveBeenCalledTimes(1);
    expect(fallback.focus).not.toHaveBeenCalled();
  });

  it("prefers a connected returnFocusRef", async () => {
    const trigger = element();
    const chosen = element();
    await closeWith(trigger, { returnFocusRef: ref(chosen) });
    expect(chosen.focus).toHaveBeenCalledTimes(1);
    expect(trigger.focus).not.toHaveBeenCalled();
  });

  it.each([null, element(false)])("passes over an unusable returnFocusRef (%#)", async (chosen) => {
    const trigger = element();
    await closeWith(trigger, { returnFocusRef: ref(chosen) });
    expect(trigger.focus).toHaveBeenCalledTimes(1);
  });

  it("falls back when the triggering row is removed in the same update", async () => {
    const trigger = element();
    const fallback = element();
    await closeWith(trigger, { fallbackFocusRef: ref(fallback) }, () => {
      trigger.isConnected = false;
    });
    expect(trigger.focus).not.toHaveBeenCalled();
    expect(fallback.focus).toHaveBeenCalledTimes(1);
  });

  it.each(["body", "documentElement"] as const)("does not treat <%s> as the trigger", async (page) => {
    const fallback = element();
    await closeWith(doc[page], { fallbackFocusRef: ref(fallback) });
    expect(doc[page].focus).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(fallback);
  });

  it("falls through a connected but disabled trigger", async () => {
    const trigger = unfocusable();
    const fallback = element();
    await closeWith(trigger, { fallbackFocusRef: ref(fallback) });
    expect(trigger.focus).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(fallback);
  });

  it("does nothing when no candidate is left", async () => {
    const trigger = element(false);
    const fallback = element(false);
    await closeWith(trigger, { fallbackFocusRef: ref(fallback) });
    expect(trigger.focus).not.toHaveBeenCalled();
    expect(fallback.focus).not.toHaveBeenCalled();
  });
});

describe("dismissal", () => {
  it.each([true, false])("handles Escape with dismissable=%s", (dismissable) => {
    const { controller, onDismiss, attach, own } = setup({ dismissable });
    attach();
    const preventDefault = vi.fn();
    controller.onCancel({ ...own, preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalledTimes(dismissable ? 1 : 0);
  });

  it("ignores `cancel` and `close` bubbling up from the content", () => {
    const { controller, dialog, onDismiss, attach, inside } = setup();
    attach();
    const preventDefault = vi.fn();
    controller.onCancel({ ...inside, preventDefault });
    dialog.open = false;
    controller.onClose(inside);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("dismisses when the browser forces the dialog closed", () => {
    const { controller, dialog, onDismiss, attach, own } = setup();
    attach();
    dialog.open = false;
    controller.onClose(own);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(dialog.showModal).toHaveBeenCalledTimes(1);
  });

  it("re-opens a forced close while not dismissable, but never after cleanup", () => {
    const { controller, dialog, onDismiss, attach, own } = setup({ dismissable: false });
    const detach = attach();
    dialog.open = false;
    controller.onClose(own);
    expect(dialog.open).toBe(true);
    expect(dialog.showModal).toHaveBeenCalledTimes(2);

    detach();
    controller.onClose(own);
    expect(dialog.showModal).toHaveBeenCalledTimes(2);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("dismisses on a backdrop click only", () => {
    const { controller, onDismiss, attach, own, inside } = setup();
    attach();
    const press = (down: typeof own, click: typeof own) => {
      controller.onPointerDown(down);
      controller.onClick(click);
    };
    press(inside, inside);
    press(inside, own); // Dragged from the content out to the backdrop.
    expect(onDismiss).not.toHaveBeenCalled();
    press(own, own);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("ignores the backdrop while not dismissable, and follows later updates", () => {
    const { controller, onDismiss, attach, own } = setup({ dismissable: false });
    attach();
    controller.onPointerDown(own);
    controller.onClick(own);
    expect(onDismiss).not.toHaveBeenCalled();

    const later = vi.fn();
    controller.update({ dismissable: true, onDismiss: later });
    controller.onPointerDown(own);
    controller.onClick(own);
    expect(later).toHaveBeenCalledTimes(1);
  });
});

const sheet = (props: Partial<SheetProps> = {}) => {
  const base: SheetProps = { title: "Edit bottle", onDismiss: () => {}, children: "Body" };
  return renderToStaticMarkup(createElement(Sheet, { ...base, ...props }));
};

/** The `<button>` whose markup contains `marker`. */
const button = (html: string, marker: string) =>
  html.match(/<button[\s\S]*?<\/button>/g)?.find((part) => part.includes(marker));

describe("Sheet markup", () => {
  it("is one dialog labelled by its heading, with a 44px Close button", () => {
    const html = sheet();
    expect(html.match(/<dialog/g)).toHaveLength(1);
    const id = html.match(/aria-labelledby="([^"]+)"/)?.[1];
    expect(html).toContain(`<h2 id="${id}"`);
    expect(button(html, 'aria-label="Close"')).toContain("min-h-[44px] min-w-[44px]");
    expect(html).toContain("Body");
    expect(button(html, 'aria-label="Back"')).toBeUndefined();
  });

  it("is a bottom sheet, centred from sm up, with no padding on the dialog itself", () => {
    const classes = sheet().match(/<dialog[^>]*class="([^"]+)"/)![1]!.split(" ");
    expect(classes).toEqual(
      expect.arrayContaining(["bottom-0", "top-auto", "rounded-t-2xl", "sm:m-auto", "sm:max-w-md", "p-0"]),
    );
  });

  it("renders nothing when closed", () => {
    expect(sheet({ open: false })).toBe("");
  });

  it("offers Back within the same dialog", () => {
    const html = sheet({ onBack: () => {}, backLabel: "Back to the list" });
    expect(html.match(/<dialog/g)).toHaveLength(1);
    expect(button(html, 'aria-label="Back to the list"')).not.toContain("disabled=");
  });

  it("removes Close and disables Back while not dismissable", () => {
    const html = sheet({ dismissable: false, onBack: () => {} });
    expect(button(html, 'aria-label="Close"')).toBeUndefined();
    expect(button(html, 'aria-label="Back"')).toContain('disabled=""');
  });
});

describe("ConfirmDialog", () => {
  const confirm = (props: Partial<ConfirmDialogProps> = {}) => {
    const base: ConfirmDialogProps = {
      title: "Delete token?",
      confirmLabel: "Delete token",
      pendingLabel: "Deleting…",
      onConfirm: () => {},
      onCancel: () => {},
      children: "This cannot be undone.",
    };
    return renderToStaticMarkup(createElement(ConfirmDialog, { ...base, ...props }));
  };

  it("has Cancel and a solid danger confirm by default", () => {
    const html = confirm();
    expect(button(html, ">Cancel<")).toContain("border-border-control");
    expect(button(html, ">Delete token<")).toContain("bg-danger-solid");
    expect(button(html, 'aria-label="Close"')).toBeDefined();
    expect(html).not.toContain("disabled=");
  });

  it.each([
    ["primary", "bg-accent"],
    ["danger", "border-danger-border"],
  ] as const)("takes the %s variant and a cancel label", (confirmVariant, expected) => {
    const html = confirm({ confirmVariant, cancelLabel: "Keep it" });
    expect(button(html, ">Delete token<")).toContain(expected);
    expect(button(html, ">Keep it<")).toBeDefined();
  });

  it("is locked and relabelled while busy", () => {
    const html = confirm({ busy: true });
    expect(button(html, "Deleting…")).toContain('aria-busy="true"');
    expect(button(html, "Deleting…")).toContain('disabled=""');
    expect(button(html, ">Cancel<")).toContain('disabled=""');
    expect(button(html, 'aria-label="Close"')).toBeUndefined();
  });
});

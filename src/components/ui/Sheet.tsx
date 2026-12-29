"use client";

// Modal surfaces on the native <dialog>: a bottom sheet on narrow screens, centred from `sm` up.
// Never nest one inside another. Swap the content of the open Sheet instead, with `onBack` to return.
import { useId, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";

import { Button } from "./Button";
import { ArrowLeftIcon, CloseIcon } from "./icons";

export type FocusRef = RefObject<HTMLElement | null>;

export interface SheetControllerOptions {
  dismissable: boolean;
  onDismiss: () => void;
  returnFocusRef?: FocusRef;
  fallbackFocusRef?: FocusRef;
}

interface DialogEvent {
  target: EventTarget | null;
  currentTarget: EventTarget | null;
}

/**
 * The dialog's behaviour, kept apart from the markup so it can be tested without a DOM.
 * `attach` opens the dialog and returns what closes it and puts focus back.
 */
export function createSheetController() {
  let options: SheetControllerOptions = { dismissable: true, onDismiss: () => {} };
  // The dialog this controller is holding open. Null while closing it ourselves, so that our own
  // `close()` is never taken for a dismissal.
  let held: HTMLDialogElement | null = null;
  let pressedBackdrop = false;

  const dismiss = () => {
    if (options.dismissable) options.onDismiss();
  };

  return {
    update(next: SheetControllerOptions) {
      options = next;
    },

    attach(dialog: HTMLDialogElement) {
      const active = document.activeElement as HTMLElement | null;
      // With nothing focused the browser reports the page itself, which is not a trigger.
      const trigger = active === document.body || active === document.documentElement ? null : active;
      held = dialog;
      if (!dialog.open) dialog.showModal();
      return () => {
        held = null;
        if (dialog.open) dialog.close();
        // After the current commit, so a row removed along with the dialog no longer counts.
        queueMicrotask(() => {
          if (dialog.open) return; // Opened again in the meantime (Strict Mode).
          for (const candidate of [options.returnFocusRef?.current, trigger, options.fallbackFocusRef?.current]) {
            if (!candidate?.isConnected) continue;
            candidate.focus();
            // A disabled or otherwise unfocusable element does not take focus: try the next one.
            if (document.activeElement === candidate) break;
          }
        });
      };
    },

    // Escape. `cancel` also bubbles up from file inputs, which is not a request to dismiss.
    onCancel(event: DialogEvent & { preventDefault: () => void }) {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      dismiss();
    },

    // A browser may close the dialog despite preventDefault (repeated Escape).
    onClose(event: DialogEvent) {
      if (event.target !== event.currentTarget) return;
      // `close` is queued, so it can arrive after the dialog has been opened again.
      if (!held || held.open) return;
      if (options.dismissable) options.onDismiss();
      else held.showModal();
    },

    onPointerDown(event: DialogEvent) {
      pressedBackdrop = event.target === held;
    },

    // The content fills the dialog, so only the backdrop targets the dialog itself. A drag that
    // starts inside and ends outside also does, hence the check on where the press began.
    onClick(event: DialogEvent) {
      if (held && event.target === held && pressedBackdrop) dismiss();
      pressedBackdrop = false;
    },
  };
}

export interface SheetProps {
  title: string;
  onDismiss: () => void;
  /** Leave out when the Sheet is rendered conditionally. */
  open?: boolean;
  /** False while a change is in flight: no Escape, backdrop, close or back. */
  dismissable?: boolean;
  /** Shows a Back button, for a second step shown in this same Sheet. */
  onBack?: () => void;
  backLabel?: string;
  /** Where focus goes on close, ahead of the element that had it on open. */
  returnFocusRef?: FocusRef;
  /** Where focus goes if that element is gone, for example with a deleted row. */
  fallbackFocusRef?: FocusRef;
  children: ReactNode;
}

export function Sheet({ open = true, ...props }: SheetProps) {
  // Closing unmounts OpenSheet, whose cleanup closes the dialog while it is still in the document.
  return open ? <OpenSheet {...props} /> : null;
}

function OpenSheet({
  title,
  onDismiss,
  dismissable = true,
  onBack,
  backLabel = "Back",
  returnFocusRef,
  fallbackFocusRef,
  children,
}: Omit<SheetProps, "open">) {
  const titleId = useId();
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  const [controller] = useState(createSheetController);

  useLayoutEffect(() => {
    controller.update({ dismissable, onDismiss, returnFocusRef, fallbackFocusRef });
  });
  // A layout effect, so the dialog is closed before React removes it.
  useLayoutEffect(() => (dialog ? controller.attach(dialog) : undefined), [controller, dialog]);

  return (
    <dialog
      ref={setDialog}
      aria-labelledby={titleId}
      onCancel={controller.onCancel}
      onClose={controller.onClose}
      onPointerDown={controller.onPointerDown}
      onClick={controller.onClick}
      className={
        "fixed inset-x-0 bottom-0 top-auto m-0 max-h-[90dvh] w-full max-w-none overflow-y-auto rounded-t-2xl " +
        "border-t border-border-control bg-surface p-0 text-ink backdrop:bg-black/75 " +
        "sm:inset-0 sm:m-auto sm:w-[calc(100%-2rem)] sm:max-w-md sm:rounded-xl sm:border"
      }
    >
      {/* The padding is here, not on the dialog, so a tap on it is not a backdrop tap. */}
      <div className="space-y-3 p-4">
        <div className="flex items-start gap-2">
          {onBack && (
            <Button variant="ghost" className="shrink-0" aria-label={backLabel} disabled={!dismissable} onClick={onBack}>
              <ArrowLeftIcon className="text-xl" />
            </Button>
          )}
          <h2 id={titleId} className="wrap-anywhere min-w-0 flex-1 self-center text-lg font-semibold">
            {title}
          </h2>
          {dismissable && (
            <Button variant="ghost" className="shrink-0" aria-label="Close" onClick={onDismiss}>
              <CloseIcon className="text-xl" />
            </Button>
          )}
        </div>
        {children}
      </div>
    </dialog>
  );
}

export interface ConfirmDialogProps {
  title: string;
  confirmLabel: string;
  confirmVariant?: "danger-solid" | "danger" | "primary";
  cancelLabel?: string;
  busy?: boolean;
  /** Replaces `confirmLabel` while busy. */
  pendingLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  returnFocusRef?: FocusRef;
  fallbackFocusRef?: FocusRef;
  children: ReactNode;
}

export function ConfirmDialog({
  title,
  confirmLabel,
  confirmVariant = "danger-solid",
  cancelLabel = "Cancel",
  busy = false,
  pendingLabel,
  onConfirm,
  onCancel,
  returnFocusRef,
  fallbackFocusRef,
  children,
}: ConfirmDialogProps) {
  return (
    <Sheet
      title={title}
      onDismiss={onCancel}
      dismissable={!busy}
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
    >
      {children}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button variant={confirmVariant} pending={busy} pendingLabel={pendingLabel} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </Sheet>
  );
}

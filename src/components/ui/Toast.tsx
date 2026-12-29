"use client";

// One toast at a time, in a fixed bottom bar. Show one only when it adds information: an Undo, an
// effect the user cannot see, or an error after a sheet or dialog has closed.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { CloseIcon, SpinnerIcon } from "./icons";

export type ToastTone = "status" | "error";

export type ToastAction = {
  label: string;
  /** Report a failure from here, with another toast: a rejection is swallowed. */
  onAction: () => void | Promise<void>;
};

export type ToastOptions = {
  message: string;
  tone?: ToastTone;
  action?: ToastAction;
  /** `null` stays until dismissed or replaced. */
  durationMs?: number | null;
};

type ToastApi = {
  show: (options: ToastOptions) => string;
  dismiss: (id?: string) => void;
};

type ActiveToast = {
  id: string;
  message: string;
  tone: ToastTone;
  action?: ToastAction;
  durationMs: number | null;
};

// Outside a provider, showing a toast does nothing.
const ToastContext = createContext<ToastApi>({ show: () => "", dismiss: () => {} });

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

function defaultDuration(tone: ToastTone, action?: ToastAction): number | null {
  if (tone === "error") return null;
  return action ? 8000 : 5000;
}

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ActiveToast | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const lastId = useRef(0);
  const startedId = useRef<string | null>(null);
  const remaining = useRef<{ id: string; ms: number } | null>(null);
  const card = useRef<HTMLDivElement>(null);

  const show = useCallback(({ message, tone = "status", action, durationMs }: ToastOptions) => {
    const id = `toast-${++lastId.current}`;
    const duration = durationMs === undefined ? defaultDuration(tone, action) : durationMs;
    setToast({ id, message, tone, action, durationMs: duration });
    return id;
  }, []);

  const dismiss = useCallback((id?: string) => {
    setToast((current) => (id === undefined || current?.id === id ? null : current));
  }, []);

  const api = useMemo(() => ({ show, dismiss }), [show, dismiss]);

  // Removing a focused or hovered element fires no blur or leave event, so re-read after each change.
  const activeId = toast?.id ?? null;
  useEffect(() => {
    setFocused(Boolean(card.current?.contains(document.activeElement)));
    if (activeId === null) setHovered(false);
  }, [activeId]);

  const running = toast !== null && runningId === toast.id;
  const paused = hovered || focused || running;

  useEffect(() => {
    if (!toast || toast.durationMs === null || paused) return;
    const { id, durationMs } = toast;
    const ms = remaining.current?.id === id ? remaining.current.ms : durationMs;
    const startedAt = Date.now();
    const timer = setTimeout(() => dismiss(id), ms);
    return () => {
      clearTimeout(timer);
      remaining.current = { id, ms: Math.min(ms, Math.max(0, ms - (Date.now() - startedAt))) };
    };
  }, [toast, paused, dismiss]);

  async function runAction({ id, action }: ActiveToast) {
    // The ref stops a second click that lands before the button re-renders as disabled.
    if (!action || startedId.current === id) return;
    startedId.current = id;
    setRunningId(id);
    try {
      await action.onAction();
    } catch {
      // The caller reports its own failures; see `ToastAction`.
    } finally {
      // By id, so a toast shown while the action ran stays up.
      dismiss(id);
    }
  }

  // The `aria-live` containers stay mounted so that screen readers are already watching them when text
  // arrives. The role sits on the message, so an idle page has no empty status or alert. The key makes a
  // repeated message a new node, which is announced again.
  const message = (tone: ToastTone) =>
    toast?.tone === tone && (
      <div key={toast.id} role={tone === "error" ? "alert" : "status"}>
        {toast.message}
      </div>
    );

  const surface = toast
    ? `pointer-events-auto flex items-center gap-2 rounded-xl border bg-surface-raised px-4 py-3 text-sm text-ink shadow-xl ${
        toast.tone === "error" ? "border-danger-border" : "border-border-control"
      }`
    : "";

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-50 px-4">
        <div
          ref={card}
          className={`mx-auto max-w-md ${surface}`.trim()}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onFocus={() => setFocused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
          }}
        >
          <div className="min-w-0 flex-1 break-words">
            <div aria-live="polite" aria-atomic="true">
              {message("status")}
            </div>
            <div aria-live="assertive" aria-atomic="true">
              {message("error")}
            </div>
          </div>
          {toast?.action && (
            <button
              // A new node per toast, so focus on the old action cannot activate the new one.
              key={toast.id}
              type="button"
              className={`inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-2 rounded-lg px-3 font-medium text-accent hover:bg-surface-pressed disabled:opacity-50 ${focusRing}`}
              disabled={running}
              aria-busy={running || undefined}
              onClick={() => void runAction(toast)}
            >
              {running && <SpinnerIcon />}
              {toast.action.label}
            </button>
          )}
          {toast && (
            <button
              type="button"
              className={`inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-lg text-ink-muted hover:bg-surface-pressed hover:text-ink ${focusRing}`}
              aria-label="Dismiss notification"
              onClick={() => dismiss(toast.id)}
            >
              <CloseIcon />
            </button>
          )}
        </div>
      </div>
    </ToastContext.Provider>
  );
}

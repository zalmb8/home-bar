"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";

import { clearDrafts } from "@/components/shell/AppHeader";
import { Button, CheckIcon, errorTextClass, inputFieldClass } from "@/components/ui";

import { apiFetch, describeFailure, isAlreadySignedOut } from "./api";
import { useGateTransition } from "./GateTransitionProvider";
import { useHydrated } from "./ui";

/** Rounded up, so the wait is never understated. */
function remaining(seconds: number): string {
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.ceil(seconds / 60);
  return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

export function GateUnlockForm() {
  const router = useRouter();
  const hydrated = useHydrated();
  const { unlockWithTransition, isValidated, isGathering } = useGateTransition();
  const [houseCode, setHouseCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(0);
  const [deadline, setDeadline] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // Counted from a deadline: background tabs throttle timers.
  useEffect(() => {
    if (!deadline) return;
    const tick = () => setWait(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    const timer = setInterval(tick, 500);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [deadline]);

  async function unlock(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const result = await apiFetch("/api/v1/auth/house-code", "POST", { houseCode });
    if (result.ok) return unlockWithTransition(() => router.replace("/"));
    setBusy(false);
    if (result.code === "HOUSE_CODE_INVALID") return setError("Incorrect House Code. Please try again.");
    if (result.code === "RATE_LIMITED") {
      const seconds = result.retryAfterSeconds ?? 60;
      setWait(seconds);
      return setDeadline(Date.now() + seconds * 1000);
    }
    setError(describeFailure(result));
  }

  return (
    // method="post" keeps the code out of the URL should a submit ever bypass the handler.
    <form
      method="post"
      onSubmit={unlock}
      className={`space-y-3 transition-opacity duration-(--duration-overlay) ${isGathering ? "opacity-0" : ""}`}
    >
      <label className="block text-left text-sm">
        House Code
        <span className="relative block">
          <input
            name="houseCode"
            value={houseCode}
            onChange={(event) => setHouseCode(event.target.value)}
            disabled={!hydrated}
            required
            maxLength={128}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            className={`${inputFieldClass} ${isValidated ? "border-ready-border! bg-ready-tint! pr-10" : ""}`}
          />
          {isValidated && <CheckIcon className="absolute top-1/2 right-3 size-5 -translate-y-1/2 text-ready" />}
        </span>
      </label>
      <Button type="submit" variant="primary" className="w-full" disabled={!hydrated || wait > 0} pending={busy}>
        Unlock
      </Button>
      {error && (
        <p role="alert" className={errorTextClass}>
          {error}
        </p>
      )}
      {wait > 0 && (
        <p role="status" className={errorTextClass}>
          Too many attempts. Try again in {remaining(wait)}, or scan the bar&apos;s QR code or ask a host for an invite link.
        </p>
      )}
    </form>
  );
}

/** A button that POSTs `{}` and then reloads the gate. */
export function GatePostButton({ path, label }: { path: string; label: string }) {
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send() {
    setBusy(true);
    const result = await apiFetch(path, "POST", {});
    if (result.ok || isAlreadySignedOut(result)) {
      if (path === "/api/v1/auth/logout") clearDrafts();
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full document load drops client state after sign-in changes
      return location.assign("/gate");
    }
    setBusy(false);
    setError(describeFailure(result));
  }

  return (
    <>
      <Button disabled={!hydrated} pending={busy} onClick={send}>
        {label}
      </Button>
      {error && (
        <p role="alert" className={errorTextClass}>
          {error}
        </p>
      )}
    </>
  );
}

"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";

import { apiFetch, describeFailure } from "./api";
import { buttonPrimary, buttonSecondary, errorClass, inputClass, useHydrated } from "./ui";

export function GateUnlockForm() {
  const router = useRouter();
  const hydrated = useHydrated();
  const [houseCode, setHouseCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  async function unlock(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const result = await apiFetch("/api/v1/auth/house-code", "POST", { houseCode });
    if (result.ok) return router.replace("/");
    setBusy(false);
    if (result.code === "HOUSE_CODE_INVALID") return setError("Incorrect House Code. Please try again.");
    if (result.code === "RATE_LIMITED") return setWait(result.retryAfterSeconds ?? 60);
    setError(describeFailure(result));
  }

  return (
    // method="post" keeps the code out of the URL should a submit ever bypass the handler.
    <form method="post" onSubmit={unlock} className="space-y-3">
      <label className="block text-left text-sm">
        House Code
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
          className={inputClass}
        />
      </label>
      <button type="submit" disabled={!hydrated || busy || wait > 0} className={`${buttonPrimary} w-full`}>
        Unlock
      </button>
      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
      {wait > 0 && (
        <p role="status" className={errorClass}>
          Too many attempts. Try again in {wait} seconds.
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
    // A 401 on sign-out means there is nothing left to end.
    if (result.ok || result.status === 401) return location.assign("/gate");
    setBusy(false);
    setError(describeFailure(result));
  }

  return (
    <>
      <button type="button" className={buttonSecondary} disabled={!hydrated || busy} onClick={send}>
        {label}
      </button>
      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
    </>
  );
}

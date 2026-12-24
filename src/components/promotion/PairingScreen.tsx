"use client";

import { useEffect, useRef, useState } from "react";

import { wipeDisplayCache } from "@/modules/promotion/client/offline-store";
import { QrCodeSvg } from "./QrCodeSvg";

const CLAIM_POLL_MS = 3_000;
const REQUEST_TIMEOUT_MS = 10_000;
const BACKOFF_MS = [5_000, 10_000, 30_000, 60_000] as const;

interface Challenge {
  pairingCode: string;
  approvalUrl: string;
  /** Lifetime by the server's clock, so a wrong TV clock cannot shorten or stretch it. */
  lifetimeMs: number;
}

const post = (path: string) =>
  fetch(path, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

async function errorCodeOf(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: { code?: string } };
    return body.error?.code ?? null;
  } catch {
    return null;
  }
}

/** The zero-data screen of an unpaired display: a code, its QR, and nothing about the bar. */
export function PairingScreen({ onPaired }: { onPaired: () => void }) {
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const paired = useRef(onPaired);

  useEffect(() => {
    paired.current = onPaired;
  }, [onPaired]);

  useEffect(() => {
    let stopped = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let countdownTimer: ReturnType<typeof setTimeout> | undefined;
    /** Bumped for every new challenge, so an old claim answer is ignored. */
    let serial = 0;
    let failures = 0;
    let retriedStaleDisplay = false;

    const backoff = (res: Response | null, retry: () => void) => {
      const retryAfter = Number(res?.headers.get("Retry-After") ?? 0) * 1000;
      const step = BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]!;
      failures += 1;
      setWaiting(true);
      pollTimer = setTimeout(retry, Math.max(step, Number.isFinite(retryAfter) ? retryAfter : 0));
    };

    const recovered = () => {
      failures = 0;
      setWaiting(false);
    };

    async function requestChallenge(): Promise<void> {
      const mine = ++serial;
      clearTimeout(pollTimer);
      clearTimeout(countdownTimer);
      setChallenge(null);
      let res: Response | null = null;
      try {
        res = await post("/api/v1/promotion/pairings");
        if (stopped) return;
        if (res.status === 401 && !retriedStaleDisplay) {
          // The 401 clears the stale hb_display cookie, so one retry gets through.
          if ((await errorCodeOf(res))?.startsWith("DISPLAY_SESSION_")) {
            retriedStaleDisplay = true;
            return await requestChallenge();
          }
        }
        if (res.status !== 201) throw new Error("pairing refused");
        const body = (await res.json()) as {
          pairingCode: string;
          approvalUrl: string;
          expiresAt: string;
          serverTime: string;
        };
        if (stopped) return;
        retriedStaleDisplay = true;
        recovered();
        const lifetimeMs = Date.parse(body.expiresAt) - Date.parse(body.serverTime);
        setChallenge({ pairingCode: body.pairingCode, approvalUrl: body.approvalUrl, lifetimeMs });
        countDown(mine, performance.now() + lifetimeMs);
        schedulePoll(mine);
      } catch {
        if (!stopped) backoff(res, () => void requestChallenge());
      }
    }

    function countDown(mine: number, deadline: number): void {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        void requestChallenge();
        return;
      }
      setSecondsLeft(Math.ceil(remaining / 1000));
      countdownTimer = setTimeout(() => {
        if (!stopped && mine === serial) countDown(mine, deadline);
      }, Math.min(1000, remaining));
    }

    function schedulePoll(mine: number): void {
      pollTimer = setTimeout(() => void claim(mine), CLAIM_POLL_MS);
    }

    async function claim(mine: number): Promise<void> {
      let res: Response | null = null;
      try {
        res = await post("/api/v1/promotion/pairings/claim");
        const status = res.status === 200 ? ((await res.json()) as { status?: string }).status : null;
        const code = res.status === 401 ? await errorCodeOf(res) : null;
        if (stopped) return;
        // A claim that succeeded counts even if a newer challenge has been asked for since.
        if (status === "claimed") {
          stopped = true;
          clearTimeout(pollTimer);
          clearTimeout(countdownTimer);
          paired.current();
          return;
        }
        if (mine !== serial) return;
        if (code === "PAIRING_CODE_INVALID") return void requestChallenge();
        if (status !== "pending") throw new Error("claim refused");
        recovered();
        schedulePoll(mine);
      } catch {
        if (!stopped && mine === serial) backoff(res, () => void claim(mine));
      }
    }

    // The old deck and ETag must be gone first, or a new session could be answered with a stale 304.
    void wipeDisplayCache().then(() => {
      if (!stopped) void requestChallenge();
    });

    return () => {
      stopped = true;
      clearTimeout(pollTimer);
      clearTimeout(countdownTimer);
    };
  }, []);

  const minutes = Math.floor(secondsLeft / 60);
  const seconds = String(secondsLeft % 60).padStart(2, "0");

  return (
    <section className="flex h-full w-full flex-col items-center justify-center gap-[3vh] p-[4vmin] text-center">
      <h1 className="text-4xl font-semibold lg:text-6xl">Home Bar — Pair Display</h1>
      <div className="flex flex-col items-center gap-[4vmin] landscape:flex-row">
        <div className="flex h-[min(44vh,70vw)] w-[min(44vh,70vw)] items-center justify-center overflow-hidden rounded-3xl bg-white">
          {challenge && <QrCodeSvg value={challenge.approvalUrl} label="Pairing QR code" className="h-full w-full" />}
        </div>
        <div className="flex flex-col items-center gap-[2vh]">
          <p
            data-testid="pairing-code"
            className="font-mono text-6xl font-bold tracking-widest whitespace-nowrap text-amber-300 lg:text-8xl"
          >
            {challenge?.pairingCode ?? "····-····"}
          </p>
          <p className="max-w-[24ch] text-2xl text-neutral-200 lg:text-3xl">
            Scan with a Co-Host phone or enter this code under Admin → Paired Displays
          </p>
          <p data-testid="pairing-countdown" className="text-xl text-neutral-400">
            {challenge ? `New code in ${minutes}:${seconds}` : " "}
          </p>
          <p role="status" className="h-7 text-xl text-neutral-400">
            {waiting ? "Waiting to connect..." : ""}
          </p>
        </div>
      </div>
    </section>
  );
}

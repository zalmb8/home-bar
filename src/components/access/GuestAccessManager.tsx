"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import { QrCodeSvg } from "@/components/promotion/QrCodeSvg";
import {
  Button,
  ChevronDownIcon,
  Chip,
  ConfirmDialog,
  errorTextClass,
  inputFieldClass,
  surfaceCardClass,
  textClass,
  useToast,
} from "@/components/ui";
import { HOUSE_CODE_LENGTH } from "@/modules/access/house-code";
import { describeFailure, mayHaveApplied } from "./api";
import { disclosureClass, PrintedCodesManager } from "./PrintedCodesManager";
import {
  CopyButton,
  LocalTime,
  SessionExpiredBanner,
  useAdminApi,
  useHydrated,
} from "./ui";

const card = `space-y-3 ${surfaceCardClass}`;
const ROTATE_HASH = "#rotate-code";

const CODE_HINT = `Leave blank to auto-generate, or enter ${HOUSE_CODE_LENGTH.min}–${HOUSE_CODE_LENGTH.max} characters`;
const TTL_PRESETS = [
  ["1h", 3600],
  ["6h", 21_600],
  ["24h", 86_400],
  ["3d", 259_200],
  ["7d", 604_800],
] as const;

interface HouseCode {
  houseCode: string | null;
  accessEpoch: number;
  rotatedAt: string;
}

interface Invite {
  inviteUrl: string;
  expiresAt: string;
}

export function GuestAccessManager({ initial }: { initial: { accessEpoch: number; rotatedAt: string } }) {
  const { expired, call } = useAdminApi();
  const hydrated = useHydrated();
  const toast = useToast();
  const codeHeading = useRef<HTMLHeadingElement>(null);
  const inviteHeading = useRef<HTMLHeadingElement>(null);
  // Set after a rotation, so that closing the dialog scrolls to the new code.
  const afterRotate = useRef<HTMLElement | null>(null);
  const [meta, setMeta] = useState(initial);
  const [code, setCode] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);

  const [custom, setCustom] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [rotated, setRotated] = useState(false);
  // Counted as the server counts it: trimmed, normalized and upper-cased code points.
  const length = Array.from(custom.trim().normalize("NFC").toUpperCase()).length;
  const customInvalid = custom !== "" && (length < HOUSE_CODE_LENGTH.min || length > HOUSE_CODE_LENGTH.max);

  const [preset, setPreset] = useState<number | "custom">(86_400);
  const [hours, setHours] = useState("48");
  const [invite, setInvite] = useState<Invite | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [minting, setMinting] = useState(false);
  const ttlSeconds = preset === "custom" ? Math.round(Number(hours) * 3600) : preset;
  const ttlInvalid = !(ttlSeconds >= 3600 && ttlSeconds <= 604_800);
  const [showLink, setShowLink] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const canShare = hydrated && typeof navigator.share === "function";

  const [rotateOpen, setRotateOpen] = useState(false);
  const rotateHeading = useRef<HTMLHeadingElement>(null);

  // Links to `#rotate-code` (the Lockdown steps) must land on the open section.
  useEffect(() => {
    let frame = 0;
    function openFromHash() {
      if (window.location.hash !== ROTATE_HASH) return;
      setRotateOpen(true);
      // Again once the section has opened, as the page may have been too short to reach it before.
      frame = requestAnimationFrame(() => rotateHeading.current?.scrollIntoView());
    }
    openFromHash();
    window.addEventListener("hashchange", openFromHash);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", openFromHash);
    };
  }, []);

  // Counts rotations, so that a link or code asked for before one is never shown after it.
  const [rotations, setRotations] = useState(0);
  const latestRotation = useRef(0);

  function clearInvite() {
    setInvite(null);
    setShowLink(false);
    setShareError(null);
  }

  function forgetLinks() {
    latestRotation.current += 1;
    setRotations(latestRotation.current);
    clearInvite();
  }

  async function fetchCode(): Promise<string | null> {
    setCodeError(null);
    const result = await call<HouseCode>("/api/v1/access/house-code");
    if (!result.ok) {
      setCodeError(describeFailure(result));
      return null;
    }
    setMeta(result.data);
    return result.data.houseCode;
  }

  async function rotate() {
    setRotating(true);
    setRotateError(null);
    setRotated(false);
    afterRotate.current = null;
    const result = await call<HouseCode>("/api/v1/access/house-code", "POST", {
      houseCode: custom === "" ? null : custom,
      confirmEpochRotation: true,
    });
    if (!result.ok && mayHaveApplied(result)) {
      // The shown code and link may be dead: drop them and read the current code back.
      setCode(null);
      forgetLinks();
      const current = await fetchCode();
      setCode(current);
      setRotateError(
        current === null
          ? "The rotation may have gone through. Reveal the House Code before sharing it."
          : "The rotation may have gone through. The House Code shown above is the current one.",
      );
    } else if (!result.ok) setRotateError(describeFailure(result));
    setRotating(false);
    if (result.ok) afterRotate.current = codeHeading.current;
    setConfirming(false);
    if (!result.ok) return;
    toast.show({ message: "House Code rotated." });
    setMeta(result.data);
    setCode(result.data.houseCode);
    setCustom("");
    setRotated(true);
    // Links and printed codes made before the rotation no longer work.
    forgetLinks();
  }

  async function mint(event: FormEvent) {
    event.preventDefault();
    setMinting(true);
    setInviteError(null);
    clearInvite();
    const startedAt = latestRotation.current;
    const result = await call<Invite>("/api/v1/access/invite-links", "POST", { ttlSeconds });
    setMinting(false);
    // The House Code rotated meanwhile, so this link may already be dead.
    if (startedAt !== latestRotation.current) return;
    if (!result.ok) return setInviteError(describeFailure(result));
    setInvite(result.data);
  }

  async function share(url: string) {
    setShareError(null);
    try {
      await navigator.share({ title: "Home Bar", url });
    } catch (error) {
      // Closing the share sheet is not a failure, nor is a second tap while it is still open.
      if (error instanceof Error && (error.name === "AbortError" || error.name === "InvalidStateError")) return;
      setShareError("Couldn\u2019t share the link. Use Copy link instead.");
    }
  }

  return (
    <>
      <SessionExpiredBanner expired={expired} />

      <section className={card} aria-labelledby="invite-link">
        <h2 id="invite-link" ref={inviteHeading} tabIndex={-1} className={textClass.heading}>
          Let a guest in
        </h2>
        <form method="post" onSubmit={mint} className="space-y-3">
          <div role="group" aria-label="Link lifetime" className="flex flex-wrap gap-x-1 gap-y-2">
            {[...TTL_PRESETS, ["Custom", "custom"] as const].map(([label, value]) => (
              <Chip
                key={label}
                className="px-2!"
                selected={preset === value}
                disabled={!hydrated}
                onClick={() => setPreset(value)}
              >
                {label}
              </Chip>
            ))}
          </div>
          {preset === "custom" && (
            <label className="block text-sm">
              Hours (1–168)
              <input
                type="number"
                inputMode="decimal"
                min={1}
                max={168}
                step="any"
                value={hours}
                onChange={(event) => setHours(event.target.value)}
                className={inputFieldClass}
              />
            </label>
          )}
          {ttlInvalid && <p className={errorTextClass}>Choose between 1 hour and 7 days (168 hours).</p>}
          <Button type="submit" variant="primary" className="w-full" disabled={!hydrated || minting || ttlInvalid}>
            Show door QR
          </Button>
        </form>
        {inviteError && <p role="alert" className={errorTextClass}>{inviteError}</p>}
        {invite && (
          <div className="space-y-2">
            <QrCodeSvg
              value={invite.inviteUrl}
              label="QR code for the new Invite Link"
              className="mx-auto block aspect-square w-full max-w-64"
            />
            <p className={`text-center ${textClass.body}`}>Ask your guest to scan this code.</p>
            <p className="text-center text-sm text-ink-muted">
              Expires <LocalTime iso={invite.expiresAt} />
            </p>
            <div className="flex flex-wrap items-start justify-center gap-2">
              {canShare && <Button onClick={() => share(invite.inviteUrl)}>Share</Button>}
              <CopyButton key={invite.inviteUrl} label="Copy link" value={invite.inviteUrl} />
            </div>
            {shareError && <p role="alert" className={errorTextClass}>{shareError}</p>}
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="ghost" aria-expanded={showLink} onClick={() => setShowLink(!showLink)}>
                {showLink ? "Hide link text" : "Show link text"}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  clearInvite();
                  // This button leaves with the code, so focus stays in the card.
                  inviteHeading.current?.focus();
                }}
              >
                Hide QR
              </Button>
            </div>
            {showLink && (
              <p data-testid="invite-url" className="break-all font-mono text-sm">
                {invite.inviteUrl}
              </p>
            )}
          </div>
        )}
        <p className="text-sm text-ink-muted">
          Individual Invite Links cannot be revoked. Rotating the House Code revokes all of them.
        </p>
      </section>

      <section className={`space-y-2 ${surfaceCardClass}`} aria-labelledby="active-code">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <h2 id="active-code" ref={codeHeading} tabIndex={-1} className={textClass.heading}>
            House Code
          </h2>
          <p className="text-sm text-ink-muted">
            Changed <LocalTime iso={meta.rotatedAt} />
          </p>
        </div>
        <p data-testid="house-code" className="break-all font-mono text-2xl">
          {code ?? "••••-••••"}
        </p>
        {rotated && code !== null && <p className="text-sm text-ready">This is the new code. Share it with your guests.</p>}
        <div className="flex flex-wrap items-start gap-2">
          <Button
            disabled={!hydrated}
            onClick={async () => setCode(code === null ? await fetchCode() : null)}
          >
            {code === null ? "Reveal" : "Hide"}
          </Button>
          {/* Remounted on hide and rotation, so no copy field outlives the code it showed. */}
          <CopyButton key={`${meta.accessEpoch}-${code === null}-${rotateError}`} label="Copy" value={code ?? fetchCode} />
        </div>
        {codeError && <p role="alert" className={errorTextClass}>{codeError}</p>}
      </section>

      <PrintedCodesManager call={call} rotations={rotations} latestRotation={latestRotation} />

      <section className={surfaceCardClass} aria-labelledby="rotate-code">
        <h2 id="rotate-code" ref={rotateHeading} className={textClass.heading}>
          <button
            type="button"
            disabled={!hydrated}
            aria-expanded={rotateOpen}
            aria-controls="rotate-panel"
            onClick={() => setRotateOpen(!rotateOpen)}
            className={`${disclosureClass} text-danger`}
          >
            Rotate House Code
            <ChevronDownIcon className={rotateOpen ? "rotate-180" : ""} />
          </button>
        </h2>
        <div id="rotate-panel" hidden={!rotateOpen} className="space-y-3 pt-3">
          <label className="block text-sm">
            Custom House Code (optional)
            <input
              value={custom}
              onChange={(event) => setCustom(event.target.value)}
              disabled={!hydrated}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={customInvalid}
              className={inputFieldClass}
            />
          </label>
          <p className={customInvalid ? errorTextClass : "text-sm text-ink-muted"}>{CODE_HINT}</p>
          <p className="text-sm text-ink-muted">
            Avoid codes that are easy to guess, such as a cocktail name and a year.
          </p>
          <Button
            variant="danger"
            disabled={!hydrated || customInvalid}
            onClick={() => {
              afterRotate.current = null;
              setConfirming(true);
            }}
          >
            Rotate code
          </Button>
          {rotateError && <p role="alert" className={errorTextClass}>{rotateError}</p>}
          {confirming && (
            <ConfirmDialog
              title="Rotate the House Code?"
              confirmLabel="Confirm rotation"
              busy={rotating}
              returnFocusRef={afterRotate}
              onConfirm={rotate}
              onCancel={() => setConfirming(false)}
            >
              <p>
                Immediately invalidates all active Guest Passes, Invite Links, and Rolling QR Tokens. Household Co-Hosts,
                Paired Displays, and API Tokens remain active.
              </p>
              <p>Printed QR codes will stop working too, and need to be created and printed again.</p>
            </ConfirmDialog>
          )}
        </div>
      </section>
    </>
  );
}

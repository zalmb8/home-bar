"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";

import { describeFailure } from "./api";
import { formatPairingCode } from "./format";
import {
  buttonDanger,
  buttonPrimary,
  buttonSecondary,
  cardClass,
  ConfirmModal,
  errorClass,
  inputClass,
  LocalTime,
  Pager,
  ResponsiveTable,
  SessionExpiredBanner,
  StatusTabs,
  useAdminApi,
  useAdminList,
  useHydrated,
} from "./ui";

const FILTERS = [
  ["active", "Active"],
  ["idle_expired", "Idle Expired"],
  ["revoked", "Revoked"],
  ["all", "All"],
] as const;

interface Display {
  id: string;
  label: string | null;
  status: "active" | "revoked" | "idle_expired";
  createdAt: string;
  lastCheckInAt: string | null;
  pairedByLabel: string;
}

export function DisplaysManager({ initialCode, canUnpair }: { initialCode: string; canUnpair: boolean }) {
  const { expired, call } = useAdminApi();
  const hydrated = useHydrated();
  const list = useAdminList<Display>("/api/v1/promotion/displays", call);
  const codeInput = useRef<HTMLInputElement>(null);

  // Pre-filled from a scanned link, but only an explicit tap ever submits it.
  const [code, setCode] = useState(initialCode);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingAll, setConfirmingAll] = useState(false);
  const [revoking, setRevoking] = useState<Display | null>(null);
  const [paired, setPaired] = useState(canUnpair);

  async function approve(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setApproveError(null);
    setNotice(null);
    const result = await call("/api/v1/promotion/pairings/approve", "POST", {
      pairingCode: code,
      label: label.trim() || null,
    });
    setBusy(false);
    if (!result.ok) {
      // A lost response can hide an approval that succeeded.
      list.reload();
      return setApproveError(
        result.code === "PAIRING_CODE_INVALID"
          ? "That Pairing Code is not valid or has expired. Check the code on the screen."
          : describeFailure(result),
      );
    }
    setCode("");
    setLabel("");
    setNotice("Display approved. It will connect in a few seconds.");
    list.reload();
  }

  async function mutate(path: string, method: string, done: string, body?: unknown) {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    const result = await call(path, method, body);
    setBusy(false);
    setConfirmingAll(false);
    setRevoking(null);
    if (!result.ok) {
      setActionError(describeFailure(result));
      list.reload();
      return false;
    }
    setNotice(done);
    list.reload();
    return true;
  }

  return (
    <>
      <SessionExpiredBanner expired={expired} />
      {notice && <p role="status">{notice}</p>}

      <section className={cardClass} aria-labelledby="approve">
        <h2 id="approve" className="text-lg font-semibold">
          Approve a Pairing Code
        </h2>
        <p className="text-sm text-neutral-300">
          Approving authorizes a new household display screen. Only approve a code you can see on your own TV or tablet.
        </p>
        <form method="post" onSubmit={approve} className="space-y-3">
          <label className="block text-sm">
            Pairing Code
            <input
              ref={codeInput}
              value={code}
              onChange={(event) => setCode(event.target.value.toUpperCase())}
              onBlur={() => setCode((current) => formatPairingCode(current) || current)}
              disabled={!hydrated}
              required
              maxLength={16}
              placeholder="XXXX-XXXX"
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              className={`${inputClass} font-mono`}
            />
          </label>
          <label className="block text-sm">
            Device label (optional)
            <input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              disabled={!hydrated}
              maxLength={80}
              placeholder="Living Room TV"
              className={inputClass}
            />
          </label>
          <button type="submit" className={buttonPrimary} disabled={!hydrated || busy || !code.trim()}>
            Authorize this display
          </button>
          {approveError && (
            <p role="alert" className={errorClass}>
              {approveError}
            </p>
          )}
        </form>
      </section>

      <section className="space-y-3" aria-labelledby="paired">
        <h2 id="paired" className="text-lg font-semibold">
          Paired Displays
        </h2>
        <StatusTabs options={FILTERS} value={list.status} onChange={list.setStatus} />
        {list.error && <p className={errorClass}>{list.error}</p>}
        {actionError && <p className={errorClass}>{actionError}</p>}
        {list.page?.items.length === 0 && (
          <div className={cardClass}>
            <p>No displays to show.</p>
            <button type="button" className={buttonSecondary} onClick={() => codeInput.current?.focus()}>
              Approve a Pairing Code
            </button>
          </div>
        )}
        {list.page && list.page.items.length > 0 && (
          <ResponsiveTable
            label="Paired Displays"
            items={list.page.items}
            columns={[
              {
                header: "Display",
                cell: (display) => (
                  <h3 className="break-all text-base font-medium">{display.label ?? "Unnamed Display"}</h3>
                ),
              },
              {
                header: "Status",
                labelled: true,
                cell: (display) => (display.status === "idle_expired" ? "idle expired" : display.status),
              },
              { header: "Paired by", labelled: true, cell: (display) => display.pairedByLabel },
              { header: "Created", labelled: true, cell: (display) => <LocalTime iso={display.createdAt} /> },
              {
                header: "Last check-in",
                labelled: true,
                cell: (display) =>
                  display.lastCheckInAt ? <LocalTime iso={display.lastCheckInAt} /> : "Awaiting first check-in",
              },
              {
                header: "Actions",
                cell: (display) =>
                  display.status !== "revoked" && (
                    <button
                      type="button"
                      className={buttonDanger}
                      disabled={busy}
                      onClick={() => setRevoking(display)}
                    >
                      Revoke
                    </button>
                  ),
              },
            ]}
          />
        )}
        {list.page && <Pager page={list.page} move={list.move} />}
        {revoking && (
          <ConfirmModal
            title={`Disconnect ${revoking.label ?? "Unnamed Display"}?`}
            confirmLabel="Revoke display"
            busy={busy}
            onConfirm={() => mutate(`/api/v1/promotion/displays/${revoking.id}`, "DELETE", "Display revoked.")}
            onCancel={() => setRevoking(null)}
          >
            <p>This screen stops immediately and must be paired again.</p>
          </ConfirmModal>
        )}
      </section>

      <section className={cardClass} aria-labelledby="bulk">
        <h2 id="bulk" className="text-lg font-semibold">
          Bulk actions
        </h2>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonDanger} disabled={!hydrated} onClick={() => setConfirmingAll(true)}>
            Revoke All Displays
          </button>
          {paired && (
            <button
              type="button"
              className={buttonSecondary}
              disabled={!hydrated || busy}
              onClick={async () => {
                const done = await mutate(
                  "/api/v1/promotion/displays/local-unpair",
                  "POST",
                  "This browser is no longer a paired display.",
                  {},
                );
                if (done) setPaired(false);
              }}
            >
              Unpair This Browser
            </button>
          )}
        </div>
        <h3 className="font-medium">Full Household Lockdown</h3>
        <ol className="list-decimal pl-5 text-sm">
          <li>Revoke all displays with the button above.</li>
          <li>
            <Link prefetch={false} href="/admin/access#rotate-code" className="inline-flex min-h-[44px] items-center underline">
              Rotate the House Code
            </Link>
          </li>
          <li>
            <Link prefetch={false} href="/admin/tokens" className="inline-flex min-h-[44px] items-center underline">
              Revoke all API Tokens
            </Link>
          </li>
        </ol>
        {confirmingAll && (
          <ConfirmModal
            title="Revoke all displays?"
            confirmLabel="Revoke all"
            busy={busy}
            onConfirm={() => mutate("/api/v1/promotion/displays", "DELETE", "All displays revoked.")}
            onCancel={() => setConfirmingAll(false)}
          >
            <p>Every paired screen stops immediately and must be paired again.</p>
          </ConfirmModal>
        )}
      </section>
    </>
  );
}

"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";

import {
  Button,
  ConfirmDialog,
  describeActionError,
  errorTextClass,
  inputFieldClass,
  Skeleton,
  surfaceCardClass,
  useToast,
} from "@/components/ui";
import { describeFailure } from "./api";
import { formatPairingCode } from "./format";
import {
  LocalTime,
  Pager,
  ResponsiveTable,
  SessionExpiredBanner,
  StatusTabs,
  useAdminApi,
  useAdminList,
  useHydrated,
} from "./ui";

const card = `space-y-3 ${surfaceCardClass}`;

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
  const toast = useToast();
  const listHeading = useRef<HTMLHeadingElement>(null);
  // Set when a confirmed revocation goes through: the triggering row leaves with the reload.
  const afterRevoke = useRef<HTMLElement | null>(null);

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

  async function mutate(path: string, method: string, action: string, done: string, body?: unknown) {
    afterRevoke.current = null;
    toast.dismiss();
    setBusy(true);
    setActionError(null);
    setNotice(null);
    const result = await call(path, method, body);
    setBusy(false);
    if (result.ok) afterRevoke.current = listHeading.current;
    setConfirmingAll(false);
    setRevoking(null);
    if (!result.ok) {
      setActionError(describeFailure(result));
      toast.show({ message: describeActionError(action, describeFailure(result)), tone: "error" });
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

      <section className={card} aria-labelledby="approve">
        <h2 id="approve" className="text-lg font-semibold">
          Approve a Pairing Code
        </h2>
        <p className="text-sm text-ink-muted">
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
              className={`${inputFieldClass} font-mono`}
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
              className={inputFieldClass}
            />
          </label>
          <Button type="submit" variant="primary" disabled={!hydrated || busy || !code.trim()}>
            Authorize this display
          </Button>
          {approveError && (
            <p role="alert" className={errorTextClass}>
              {approveError}
            </p>
          )}
        </form>
      </section>

      <section className="space-y-3" aria-labelledby="paired">
        <h2 id="paired" ref={listHeading} tabIndex={-1} className="text-lg font-semibold">
          Paired Displays
        </h2>
        <StatusTabs options={FILTERS} value={list.status} onChange={list.setStatus} />
        {list.error && <p role="alert" className={errorTextClass}>{list.error}</p>}
        {actionError && <p role="alert" className={errorTextClass}>{actionError}</p>}
        {!list.page && !list.error && (
          <div aria-busy="true">
            <p role="status" className="sr-only">
              Loading displays…
            </p>
            <Skeleton className="h-24" />
          </div>
        )}
        {list.page?.items.length === 0 && (
          <div className={card}>
            <p>No displays to show.</p>
            <Button onClick={() => codeInput.current?.focus()}>
              Approve a Pairing Code
            </Button>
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
                    <Button
                      variant="danger"
                      disabled={busy}
                      onClick={() => {
                        afterRevoke.current = null;
                        setRevoking(display);
                      }}
                    >
                      Revoke
                    </Button>
                  ),
              },
            ]}
          />
        )}
        {list.page && <Pager page={list.page} move={list.move} />}
        {revoking && (
          <ConfirmDialog
            returnFocusRef={afterRevoke}
            fallbackFocusRef={listHeading}
            title={`Disconnect ${revoking.label ?? "Unnamed Display"}?`}
            confirmLabel="Revoke display"
            busy={busy}
            onConfirm={() =>
              mutate(`/api/v1/promotion/displays/${revoking.id}`, "DELETE", "revoke the display", "Display revoked.")
            }
            onCancel={() => setRevoking(null)}
          >
            <p>This screen stops immediately and must be paired again.</p>
          </ConfirmDialog>
        )}
      </section>

      <section className={card} aria-labelledby="bulk">
        <h2 id="bulk" className="text-lg font-semibold">
          Bulk actions
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="danger"
            disabled={!hydrated}
            onClick={() => {
              afterRevoke.current = null;
              setConfirmingAll(true);
            }}
          >
            Revoke All Displays
          </Button>
          {paired && (
            <Button
              disabled={!hydrated || busy}
              onClick={async () => {
                const done = await mutate(
                  "/api/v1/promotion/displays/local-unpair",
                  "POST",
                  "unpair this browser",
                  "This browser is no longer a paired display.",
                  {},
                );
                if (done) setPaired(false);
              }}
            >
              Unpair This Browser
            </Button>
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
          <ConfirmDialog
            returnFocusRef={afterRevoke}
            fallbackFocusRef={listHeading}
            title="Revoke all displays?"
            confirmLabel="Revoke all"
            busy={busy}
            onConfirm={() =>
              mutate("/api/v1/promotion/displays", "DELETE", "revoke all displays", "All displays revoked.")
            }
            onCancel={() => setConfirmingAll(false)}
          >
            <p>Every paired screen stops immediately and must be paired again.</p>
          </ConfirmDialog>
        )}
      </section>
    </>
  );
}

"use client";

import { Fragment, useRef, useState, type FormEvent, type RefObject } from "react";
import { createPortal } from "react-dom";

import { QrCodeSvg } from "@/components/promotion/QrCodeSvg";
import {
  Button,
  ChevronDownIcon,
  describeActionError,
  errorTextClass,
  inputFieldClass,
  Sheet,
  Skeleton,
  surfaceCardClass,
  textClass,
  useToast,
} from "@/components/ui";
import { describeFailure, mayHaveApplied } from "./api";
import { LocalTime, Pager, ResponsiveTable, useAdminApi, useAdminList, useHydrated } from "./ui";

const ENDPOINT = "/api/v1/access/printed-codes";
const LABEL_MAX = 80;
const MAYBE_REVOKED = "The code may have been revoked. Check the list.";

// A sign gets smudged and scratched. Q restores up to a quarter of the code; H would restore a little
// more, but its extra modules are smaller at the same printed size and so harder to scan.
const SIGN_ECC = "Q";

/** A card heading that opens and closes the rest of its card. */
export const disclosureClass =
  "flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg text-left " +
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

// Below `md` the table's rows are cards of their own: here they are ruled lines, so no box sits in a box.
const RULED_ROWS =
  "max-md:[&_tr]:rounded-none max-md:[&_tr]:border-x-0 max-md:[&_tr]:border-b-0 max-md:[&_tr]:bg-transparent " +
  "max-md:[&_tr]:px-0 max-md:[&_tr]:pb-0";

interface PrintedCode {
  id: string;
  label: string;
  /** Only active codes have one, and this list asks for no others. */
  entryUrl: string;
  createdAt: string;
  lastScannedAt: string | null;
}

export function PrintedCodesManager({
  call,
  rotations,
  latestRotation,
}: {
  call: ReturnType<typeof useAdminApi>["call"];
  rotations: number;
  latestRotation: RefObject<number>;
}) {
  const hydrated = useHydrated();
  const toast = useToast();
  // Counts revocations that went through or may have. With the rotations, each one hides the rows at
  // once, so a dead code cannot be viewed or printed while the list is read again, or if that fails.
  const [revocations, setRevocations] = useState(0);
  const list = useAdminList<PrintedCode>(ENDPOINT, call, rotations + revocations);
  const heading = useRef<HTMLHeadingElement>(null);
  // Set when a revocation goes through: the triggering row leaves with the reload.
  const afterRevoke = useRef<HTMLElement | null>(null);

  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [created, setCreated] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState<{ id: string; step: "view" | "revoke"; fromView: boolean } | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  // Counted as the server counts it: trimmed code points.
  const length = Array.from(label.trim()).length;
  // Read from the list each time, so the Sheet closes as soon as its code leaves it.
  const item = list.page?.items.find((code) => code.id === open?.id);
  // Forgotten too, or the Sheet would reopen by itself if the row came back.
  if (open && !item) setOpen(null);

  async function create(event: FormEvent) {
    event.preventDefault();
    setCreating(true);
    setCreateError(null);
    setCreated(null);
    const startedAt = latestRotation.current;
    const result = await call<PrintedCode>(ENDPOINT, "POST", { label });
    setCreating(false);
    // Newest first, so the new code is on the first page. Hidden rows may be from a later one.
    if (!list.page || list.page.pagination.offset > 0) list.setStatus("active");
    else list.reload();
    // The House Code rotated meanwhile, so this code may already be dead. The list says which.
    if (startedAt !== latestRotation.current) return;
    if (!result.ok) {
      return setCreateError(
        mayHaveApplied(result)
          ? "The code may have been created. Check the list before trying again."
          : describeFailure(result),
      );
    }
    setLabel("");
    setCreated(startedAt);
  }

  function show(id: string, step: "view" | "revoke") {
    afterRevoke.current = null;
    setOpen({ id, step, fromView: false });
  }

  async function revoke(id: string) {
    toast.dismiss();
    setRevoking(true);
    setRevokeError(null);
    setCreated(null);
    const result = await call(`${ENDPOINT}/${id}`, "DELETE");
    setRevoking(false);
    const maybe = !result.ok && mayHaveApplied(result);
    setOpen(null);
    // A revocation that may have applied must not leave the code on screen either.
    if (result.ok || maybe) {
      afterRevoke.current = heading.current;
      setRevocations((count) => count + 1);
    } else list.reload();
    if (result.ok) return;
    const detail = maybe ? MAYBE_REVOKED : describeFailure(result);
    setRevokeError(detail);
    toast.show({
      message: maybe ? MAYBE_REVOKED : describeActionError("revoke the printed code", detail),
      tone: "error",
    });
  }

  return (
    <section className={surfaceCardClass} aria-labelledby="printed-codes">
      <h2 id="printed-codes" ref={heading} tabIndex={-1} className={textClass.heading}>
        <button
          type="button"
          disabled={!hydrated}
          aria-expanded={expanded}
          aria-controls="printed-panel"
          onClick={() => setExpanded(!expanded)}
          className={disclosureClass}
        >
          <span>
            Printed QR signs
            {list.page && (
              <span className="ml-2 text-sm font-normal tabular-nums text-ink-muted">
                {list.page.pagination.total} active
              </span>
            )}
          </span>
          <ChevronDownIcon className={expanded ? "rotate-180" : ""} />
        </button>
      </h2>
      {/* Hidden, not unmounted, so a draft label or an error outlasts closing the section. */}
      <div id="printed-panel" hidden={!expanded} className="space-y-3 pt-3">
        <p className="text-sm text-ink-muted">
          A sign your guests can scan until you revoke its code. Anyone with the sign, or a photo of it, can get in, so
          keep it indoors.
        </p>
        <form method="post" onSubmit={create} className="space-y-3">
          <label className="block text-sm">
            Label (only Co-Hosts see it)
            <input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              disabled={!hydrated}
              required
              autoComplete="off"
              placeholder="Bar shelf sign"
              aria-invalid={length > LABEL_MAX}
              className={inputFieldClass}
            />
          </label>
          {length > LABEL_MAX && <p className={errorTextClass}>Use {LABEL_MAX} characters or fewer.</p>}
          <Button type="submit" disabled={!hydrated || creating || length === 0 || length > LABEL_MAX}>
            Create printed code
          </Button>
        </form>
        {createError && <p role="alert" className={errorTextClass}>{createError}</p>}
        {created === rotations && (
          <p role="status" className="text-sm text-ready">
            Printed code created. View it to print the sign.
          </p>
        )}

        {list.error && <p role="alert" className={errorTextClass}>{list.error}</p>}
        {revokeError && <p role="alert" className={errorTextClass}>{revokeError}</p>}
        {!list.page && !list.error && (
          <div aria-busy="true">
            <p role="status" className="sr-only">
              Loading printed codes…
            </p>
            <Skeleton className="h-24" />
          </div>
        )}
        {list.page?.items.length === 0 && <p className="text-sm">No printed codes yet.</p>}
        {list.page && list.page.items.length > 0 && (
          <div className={RULED_ROWS}>
            <ResponsiveTable
              label="Printed QR codes"
              items={list.page.items}
              columns={[
                {
                  header: "Label",
                  cell: (code) => <h3 className="wrap-anywhere text-base font-medium">{code.label}</h3>,
                },
                { header: "Created", labelled: true, cell: (code) => <LocalTime iso={code.createdAt} /> },
                {
                  header: "Last scan",
                  labelled: true,
                  cell: (code) => (code.lastScannedAt ? <LocalTime iso={code.lastScannedAt} /> : "Never scanned"),
                },
                {
                  header: "Actions",
                  cell: (code) => (
                    <div className="flex flex-wrap gap-2 md:flex-nowrap">
                      <Button onClick={() => show(code.id, "view")}>View</Button>
                      <Button variant="danger" onClick={() => show(code.id, "revoke")}>
                        Revoke
                      </Button>
                    </div>
                  ),
                },
              ]}
            />
          </div>
        )}
        {list.page && <Pager page={list.page} move={list.move} />}
      </div>

      {open && item && (
        <Sheet
          title={open.step === "view" ? item.label : `Revoke ${item.label}?`}
          onDismiss={() => setOpen(null)}
          dismissable={!revoking}
          returnFocusRef={afterRevoke}
          fallbackFocusRef={heading}
          onBack={
            open.step === "revoke" && open.fromView
              ? () => setOpen({ id: item.id, step: "view", fromView: false })
              : undefined
          }
        >
          {/* Keyed, so that each step mounts its own buttons and `autoFocus` runs. */}
          {open.step === "view" ? (
            <Fragment key="view">
              <QrCodeSvg
                value={item.entryUrl}
                ecc={SIGN_ECC}
                label="Printed guest QR code"
                className="mx-auto block aspect-square w-full max-w-72"
              />
              <p className="text-sm text-ink-muted">
                Anyone with the sign, or a photo of it, can get in until this code is revoked. Keep it indoors.
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="danger" onClick={() => setOpen({ id: item.id, step: "revoke", fromView: true })}>
                  Revoke
                </Button>
                <Button variant="primary" autoFocus onClick={() => window.print()}>
                  Print sign
                </Button>
              </div>
              <PrintSign url={item.entryUrl} />
            </Fragment>
          ) : (
            <Fragment key="revoke">
              <p>This sign stops working at the next scan.</p>
              <p>
                Guest Passes already issued from it last up to 24 hours. Rotating the House Code ends them at once.
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button autoFocus disabled={revoking} onClick={() => setOpen(null)}>
                  Cancel
                </Button>
                <Button variant="danger-solid" pending={revoking} onClick={() => revoke(item.id)}>
                  Revoke code
                </Button>
              </div>
            </Fragment>
          )}
        </Sheet>
      )}
    </section>
  );
}

/**
 * What printing outputs while a code is open: the code and one line for guests. It sits directly in
 * <body>, where the print styles in globals.css can hide everything else, the open dialog included.
 */
function PrintSign({ url }: { url: string }) {
  return createPortal(
    <div className="print-sign" data-testid="print-sign">
      {/* Only while a sign exists. No page margin leaves no room for the browser's URL and date lines. */}
      <style>{"@page { margin: 0; }"}</style>
      <QrCodeSvg value={url} ecc={SIGN_ECC} label="Printed sign QR code" />
      <p>Scan to open the drinks menu</p>
    </div>,
    document.body,
  );
}

"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import {
  Badge,
  Button,
  ConfirmDialog,
  describeActionError,
  errorTextClass,
  inputFieldClass,
  Sheet,
  Skeleton,
  surfaceCardClass,
  useToast,
} from "@/components/ui";
import { describeFailure, mayHaveApplied } from "./api";
import {
  CopyButton,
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
  ["expired", "Expired"],
  ["revoked", "Revoked"],
  ["all", "All"],
] as const;
const SCOPES = [
  ["read", "Read household data."],
  ["write", "Read and change catalog content, and create Invite Links."],
  ["admin", "Also manage the House Code, paired displays and moderation."],
] as const;
const DAY = 86_400;
const PRESETS = [7, 30, 90, 180, 365];

interface Token {
  id: string;
  label: string;
  maskedToken: string;
  scope: string;
  status: "active" | "expired" | "revoked";
  expiresAt: string;
  lastUsedAt: string | null;
  createdByDisplayName: string;
  creatorIsFormerCoHost: boolean;
}

export function ApiTokensManager() {
  const { expired, call } = useAdminApi();
  const hydrated = useHydrated();
  const list = useAdminList<Token>("/api/v1/tokens", call);
  const labelInput = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const listHeading = useRef<HTMLHeadingElement>(null);
  // Set when a confirmed revocation goes through: the triggering row leaves with the reload.
  const afterRevoke = useRef<HTMLElement | null>(null);

  const [label, setLabel] = useState("");
  const [scope, setScope] = useState("read");
  const [preset, setPreset] = useState("90");
  const [amount, setAmount] = useState("14");
  const [unit, setUnit] = useState(DAY);
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingAll, setConfirmingAll] = useState(false);
  const [revoking, setRevoking] = useState<Token | null>(null);
  // The only copy of the raw token. Cleared as soon as the dialog closes.
  const [secret, setSecret] = useState<string | null>(null);

  const ttlSeconds = preset === "custom" ? Math.round(Number(amount) * unit) : Number(preset) * DAY;
  const ttlInvalid = !(ttlSeconds >= 3600 && ttlSeconds <= 365 * DAY);

  // A page kept in the back/forward cache must not still hold the token.
  useEffect(() => {
    const clear = () => setSecret(null);
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setCreateError(null);
    const result = await call<{ token: string }>("/api/v1/tokens", "POST", { label, scope, ttlSeconds });
    setBusy(false);
    if (!result.ok) {
      list.reload();
      return setCreateError(
        mayHaveApplied(result)
          ? "A token may have been created, but its secret was lost. If it is in the list, revoke it and create another."
          : describeFailure(result),
      );
    }
    setSecret(result.data.token);
    setLabel("");
  }

  function dismissSecret() {
    setSecret(null);
    list.reload();
  }

  async function revoke(path: string, action: string) {
    afterRevoke.current = null;
    toast.dismiss();
    setBusy(true);
    setActionError(null);
    const result = await call(path, "DELETE");
    setBusy(false);
    if (result.ok) afterRevoke.current = listHeading.current;
    setConfirmingAll(false);
    setRevoking(null);
    if (!result.ok) {
      setActionError(describeFailure(result));
      toast.show({ message: describeActionError(action, describeFailure(result)), tone: "error" });
    }
    list.reload();
  }

  return (
    <>
      <SessionExpiredBanner expired={expired} />

      <section className={card} aria-labelledby="create">
        <h2 id="create" className="text-lg font-semibold">
          New API Token
        </h2>
        <form method="post" onSubmit={create} className="space-y-3">
          <label className="block text-sm">
            Label
            <input
              ref={labelInput}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              disabled={!hydrated}
              required
              maxLength={80}
              autoComplete="off"
              className={inputFieldClass}
            />
          </label>
          <fieldset className="space-y-2">
            <legend className="text-sm">Scope</legend>
            {SCOPES.map(([value, description]) => (
              <label
                key={value}
                className="flex min-h-[44px] items-center gap-3 rounded-lg border border-border-control p-2 has-checked:border-accent"
              >
                <input
                  type="radio"
                  className="accent-accent"
                  name="scope"
                  value={value}
                  checked={scope === value}
                  onChange={() => setScope(value)}
                  disabled={!hydrated}
                />
                <span className="min-w-0">
                  <span className="font-medium">{value}</span>
                  <span className="block text-sm text-ink-muted">{description}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="text-sm text-ink-muted">
            <p>No API Token, whatever its scope, can ever:</p>
            <ul className="list-disc pl-5">
              <li>manage API Tokens</li>
              <li>use Promotion Mode or the Rolling QR</li>
              <li>write a Review</li>
            </ul>
          </div>
          <label className="block text-sm">
            Expires after
            <select
              value={preset}
              onChange={(event) => setPreset(event.target.value)}
              disabled={!hydrated}
              className={inputFieldClass}
            >
              {PRESETS.map((days) => (
                <option key={days} value={String(days)}>
                  {days}d
                </option>
              ))}
              <option value="custom">Custom</option>
            </select>
          </label>
          {preset === "custom" && (
            <div className="flex gap-2">
              <label className="min-w-0 flex-1 text-sm">
                Duration
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step="any"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  className={inputFieldClass}
                />
              </label>
              <label className="min-w-0 flex-1 text-sm">
                Unit
                <select value={unit} onChange={(event) => setUnit(Number(event.target.value))} className={inputFieldClass}>
                  <option value={3600}>hours</option>
                  <option value={DAY}>days</option>
                </select>
              </label>
            </div>
          )}
          {ttlInvalid && <p className={errorTextClass}>Choose between 1 hour and 365 days.</p>}
          <Button type="submit" variant="primary" disabled={!hydrated || busy || ttlInvalid || !label.trim()}>
            Create API Token
          </Button>
          {createError && (
            <p role="alert" className={errorTextClass}>
              {createError}
            </p>
          )}
        </form>
      </section>

      {secret !== null && (
        <Sheet title="Your new API Token" onDismiss={dismissSecret} dismissable={false} fallbackFocusRef={listHeading}>
          <p role="alert" className="font-semibold text-accent-2">
            Copy this token now — it will never be shown again.
          </p>
          <p data-testid="token-secret" className="break-all rounded-lg border border-border-control bg-bg p-3 font-mono">
            {secret}
          </p>
          <CopyButton label="Copy Token" value={secret} />
          <Button variant="primary" className="w-full" onClick={dismissSecret}>
            Done
          </Button>
        </Sheet>
      )}

      <section className="space-y-3" aria-labelledby="tokens">
        <h2 id="tokens" ref={listHeading} tabIndex={-1} className="text-lg font-semibold">
          API Tokens
        </h2>
        <StatusTabs options={FILTERS} value={list.status} onChange={list.setStatus} />
        {list.error && <p role="alert" className={errorTextClass}>{list.error}</p>}
        {actionError && <p role="alert" className={errorTextClass}>{actionError}</p>}
        {!list.page && !list.error && (
          <div aria-busy="true">
            <p role="status" className="sr-only">
              Loading API Tokens…
            </p>
            <Skeleton className="h-24" />
          </div>
        )}
        {list.page?.items.length === 0 && (
          <div className={card}>
            <p>No API Tokens to show.</p>
            <Button onClick={() => labelInput.current?.focus()}>
              Create API Token
            </Button>
          </div>
        )}
        {list.page && list.page.items.length > 0 && (
          <ResponsiveTable
            label="API Tokens"
            items={list.page.items}
            columns={[
              {
                header: "Token",
                cell: (token) => (
                  <>
                    <h3 className="break-all text-base font-medium">{token.label}</h3>
                    <p className="break-all font-mono">{token.maskedToken}</p>
                  </>
                ),
              },
              { header: "Scope", labelled: true, cell: (token) => token.scope },
              { header: "Status", labelled: true, cell: (token) => token.status },
              {
                header: "Created by",
                labelled: true,
                cell: (token) => (
                  <>
                    {token.createdByDisplayName}{" "}
                    {token.creatorIsFormerCoHost && (
                      <Badge tone="warn">Former Co-Host</Badge>
                    )}
                  </>
                ),
              },
              { header: "Expires", labelled: true, cell: (token) => <LocalTime iso={token.expiresAt} /> },
              {
                header: "Last used",
                labelled: true,
                cell: (token) => (token.lastUsedAt ? <LocalTime iso={token.lastUsedAt} /> : "Never used"),
              },
              {
                header: "Actions",
                cell: (token) =>
                  token.status !== "revoked" && (
                    <Button
                      variant="danger"
                      disabled={busy}
                      onClick={() => {
                        afterRevoke.current = null;
                        setRevoking(token);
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
            title={`Revoke ${revoking.label}?`}
            confirmLabel="Revoke token"
            busy={busy}
            onConfirm={() => revoke(`/api/v1/tokens/${revoking.id}`, "revoke the token")}
            onCancel={() => setRevoking(null)}
          >
            <p>Scripts and integrations using this token stop working immediately.</p>
          </ConfirmDialog>
        )}
        <Button
          variant="danger"
          disabled={!hydrated}
          onClick={() => {
            afterRevoke.current = null;
            setConfirmingAll(true);
          }}
        >
          Revoke All API Tokens
        </Button>
        {confirmingAll && (
          <ConfirmDialog
            returnFocusRef={afterRevoke}
            fallbackFocusRef={listHeading}
            title="Revoke all API Tokens?"
            confirmLabel="Revoke all"
            busy={busy}
            onConfirm={() => revoke("/api/v1/tokens", "revoke all API Tokens")}
            onCancel={() => setConfirmingAll(false)}
          >
            <p>Every script and integration using an API Token stops working immediately.</p>
          </ConfirmDialog>
        )}
      </section>
    </>
  );
}

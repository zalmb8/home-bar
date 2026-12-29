"use client";

import { Button, surfaceCardClass } from "@/components/ui";
import { useRef, useState } from "react";

import { isSessionExpired } from "@/components/access/api";
import { SessionExpiredBanner, useHydrated } from "@/components/access/ui";

const card = `space-y-3 ${surfaceCardClass}`;

const FALLBACK_FILENAME = "home-bar-backup.tar.gz";
const NOT_SAVED = "No backup was saved.";

async function failureMessage(response: Response): Promise<{ message: string; expired: boolean }> {
  // A proxy may answer with HTML, which must not hide the status.
  const error = (await response.json().catch(() => null))?.error;
  const code: string = error?.code ?? "";
  const retryAfter =
    error?.details?.retryAfterSeconds ?? (Number(response.headers.get("retry-after")) || null);
  if (response.status === 429) {
    return { expired: false, message: `Export limit reached. Try again in ${retryAfter ?? 900} seconds.` };
  }
  if (response.status === 503) {
    return {
      expired: false,
      message:
        error?.details?.reason === "export_already_in_progress"
          ? "Another backup export is currently running. Retry in 30 seconds."
          : "The service is temporarily unavailable. Please try again shortly.",
    };
  }
  if (isSessionExpired({ ok: false, status: response.status, code, retryAfterSeconds: null, fields: [] })) {
    return { expired: true, message: NOT_SAVED };
  }
  return { expired: false, message: `The export failed. ${NOT_SAVED} Please try again.` };
}

function save(blob: Blob, disposition: string | null) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = /filename="([^"]+)"/.exec(disposition ?? "")?.[1] ?? FALLBACK_FILENAME;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function ExportBackupClient() {
  const hydrated = useHydrated();
  const [isExporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [expired, setExpired] = useState(false);
  // State updates lag a fast second click; the ref does not.
  const running = useRef(false);

  async function download() {
    if (running.current) return;
    running.current = true;
    setExporting(true);
    setError(null);
    setSaved(false);
    try {
      const response = await fetch("/api/v1/admin/export", { method: "POST", credentials: "same-origin" });
      if (response.ok) {
        // Rejects if the server cuts the stream, so a partial archive is never saved.
        const blob = await response.blob();
        save(blob, response.headers.get("content-disposition"));
        setSaved(true);
      } else {
        const failure = await failureMessage(response);
        setExpired(failure.expired);
        setError(failure.message);
      }
    } catch {
      setError(`The download was interrupted. ${NOT_SAVED} Check your connection and try again.`);
    } finally {
      running.current = false;
      setExporting(false);
    }
  }

  return (
    <>
      <SessionExpiredBanner expired={expired} />
      <section
        aria-labelledby="backup-warning"
        className="space-y-2 rounded-xl border border-warn-border bg-warn-tint p-4 text-sm"
      >
        <h2 id="backup-warning" className="text-base font-semibold text-accent-2">
          This backup is private
        </h2>
        <p>
          <strong>Included:</strong> cocktails, recipes, inventory, Promotion Mode settings, reviews (including
          hidden ones and retained hides), reviewer display names and Google account IDs, and Home Bar&rsquo;s
          copies of cocktail photos and reviewer avatars.
        </p>
        <p>
          <strong>Excluded:</strong> email addresses, House Codes, Google sign-in tokens, sessions, paired
          displays and API Tokens.
        </p>
        <p>
          Keep the file somewhere private. Never put it in a public bucket or a Git repository, and encrypt it
          before uploading it to cloud storage.
        </p>
      </section>
      <section aria-label="Download" className={card}>
        <p className="text-sm text-ink-muted">You can export up to 2 backups every 15 minutes.</p>
        <Button
          variant="primary" className="w-full sm:w-auto"
          disabled={!hydrated || isExporting}
          onClick={download}
        >
          Download backup
        </Button>
        <p role="status" className="text-sm text-ink-muted">
          {isExporting ? "Preparing and streaming backup..." : saved ? "Backup downloaded." : ""}
        </p>
        {error && (
          <p role="alert" className="rounded-lg border border-danger-border p-3 text-sm text-danger">
            {error}
          </p>
        )}
      </section>
    </>
  );
}

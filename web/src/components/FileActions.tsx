import { ShareAction } from "@/components/ShareDialog";
import { Button } from "@/components/ui/button";
import { api, fetchFileBlob, mintDownloadAlias, mintDownloadUrl, revokeAlias } from "@/lib/api";
import { absUrl } from "@/lib/tokens";
import type { FileInfo } from "@/lib/types";
import { useState } from "react";
import { toast } from "sonner";

interface FileActionsProps {
  token: string;
  file: FileInfo;
  /** False when the token lacks files:download — no signed link can be
   *  minted, so Open / Download / Share simply do not exist. */
  canDownload?: boolean;
  canDelete?: boolean;
  onFilesChanged: () => Promise<void>;
}

/** Above this, Open/Download mint a signed URL and stream instead of
 *  holding the whole file as a Blob in tab memory. */
const BLOB_MAX_BYTES = 50 * 1024 * 1024;

/** Types a browser runs as a document (mirrors the server's sandbox-CSP
 *  rule, file-headers.ts). A Blob URL inherits this page's origin and
 *  carries no CSP, so scriptable bytes must never open from one — the
 *  signed link's `Content-Security-Policy: sandbox` is the guard. */
function isScriptable(mimeType: string): boolean {
  const mime = mimeType.toLowerCase().trim();
  return mime === "text/html" || mime.endsWith("+xml") || mime.endsWith("/xml");
}

/** Types the server serves inline (errors.ts contentDisposition); the
 *  rest are attachments, so Open downloads them like Download does. */
function isInline(mimeType: string): boolean {
  const mime = mimeType.toLowerCase().trim();
  return (
    mime.startsWith("video/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("image/") ||
    mime === "application/pdf" ||
    mime.startsWith("text/")
  );
}

/** A tab opened inside the click, showing what is loading. Opening it
 *  before any await keeps the user-activation a later window.open
 *  would lose to the popup blocker. */
function loadingTab(filename: string): Window | null {
  const tab = window.open("", "_blank");
  if (tab) {
    try {
      tab.document.title = filename;
      tab.document.body.textContent = `Loading ${filename}…`;
    } catch {
      // A blank tab that still navigates beats no tab.
    }
  }
  return tab;
}

/** Hand a Blob to the browser: inline in the tab, or as a download
 *  under the file's name (the attachment disposition, client-side). */
function presentBlob(blob: Blob, filename: string, tab: Window | null, inline: boolean): void {
  const url = URL.createObjectURL(blob);
  // Revoke late: the new tab / download reads the Blob after we
  // return, and an immediate revoke can race that read.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  if (inline) {
    if (tab) tab.location.href = url;
    else window.open(url, "_blank");
    return;
  }
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Which door Open/Download takes: Blob inline, Blob download, or the
 *  signed link (large file, or scriptable Open). */
function openRoute(f: FileInfo, download: boolean): { inline: boolean; useBlob: boolean } {
  const scriptable = isScriptable(f.mime_type);
  return {
    inline: !download && isInline(f.mime_type) && !scriptable,
    useBlob: f.size_bytes <= BLOB_MAX_BYTES && (download || !scriptable),
  };
}

/** Blob door, with the signed link as fallback for any fetch failure;
 *  only a failure of both surfaces, as a toast. */
async function openViaBlob(
  token: string,
  f: FileInfo,
  download: boolean,
  inline: boolean,
  openSigned: (download: boolean, tab: Window | null) => Promise<void>,
): Promise<void> {
  const tab = inline ? loadingTab(f.filename) : null;
  try {
    presentBlob(await fetchFileBlob(token, f.file_id), f.filename, tab, inline);
  } catch {
    try {
      await openSigned(download, tab);
    } catch (e) {
      tab?.close();
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }
}

/** Open / Download / Share / Delete for one active file.
 *  Open/Download fetch the bytes with the bearer token and hand the
 *  browser a Blob URL — no signed-URL mint round trip before the
 *  bytes move. Large files, scriptable Open, and any fetch failure
 *  fall back to the signed link in a new tab. */
export function FileActions({
  token,
  file: f,
  canDownload = true,
  canDelete = true,
  onFilesChanged,
}: FileActionsProps) {
  const [busy, setBusy] = useState(false);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };

  const openSigned = async (download: boolean, tab: Window | null) => {
    const res = await mintDownloadUrl(token, f.file_id);
    const url = download ? `${absUrl(res.download_url)}&download=1` : absUrl(res.download_url);
    if (tab) tab.location.href = url;
    else window.open(url, "_blank");
  };

  const open = (download: boolean) =>
    run(async () => {
      const { inline, useBlob } = openRoute(f, download);
      if (!useBlob) {
        await openSigned(download, null);
        return;
      }
      await openViaBlob(token, f, download, inline, openSigned);
    });

  const remove = () => {
    if (
      !window.confirm(
        `Delete ${f.filename}? It disappears now; Telegram cleanup runs in the background.`,
      )
    ) {
      return;
    }
    void run(async () => {
      const res = await api<{ cleanup_job_id?: string }>(
        token,
        `/api/files/${encodeURIComponent(f.file_id)}`,
        { method: "DELETE" },
      );
      toast.success(`Deleting. Cleanup job: ${res.cleanup_job_id ?? "?"}`);
      await onFilesChanged();
    });
  };

  return (
    <>
      {canDownload ? (
        <>
          <Button size="sm" onClick={() => void open(false)} disabled={busy}>
            Open
          </Button>
          <Button size="sm" variant="secondary" onClick={() => void open(true)} disabled={busy}>
            Download
          </Button>
          <ShareAction
            label="Share"
            title="Share file"
            description={`Anyone with this link can download ${f.filename} until it expires.`}
            disabled={busy}
            mint={async () => {
              const res = await mintDownloadUrl(token, f.file_id);
              return { url: absUrl(res.download_url), expiresAt: res.expires_at };
            }}
            memorable={{
              allowCustom: true,
              mint: async (custom) => {
                const res = await mintDownloadAlias(token, f.file_id, custom);
                return {
                  alias: res.alias,
                  url: absUrl(res.url),
                  expiresAt: res.expires_at,
                  custom: res.custom,
                };
              },
              revoke: (alias) => revokeAlias(token, alias),
            }}
          />
        </>
      ) : null}
      {canDelete ? (
        // Quiet destructive: red text, no filled red block competing
        // with Open on every row. The confirm dialog is the guard.
        <Button
          size="sm"
          variant="ghost"
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={remove}
          disabled={busy}
        >
          Delete
        </Button>
      ) : null}
    </>
  );
}

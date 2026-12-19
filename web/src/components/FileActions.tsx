import { Button } from "@/components/ui/button";
import { api, mintDownloadUrl } from "@/lib/api";
import { fmtTime } from "@/lib/format";
import { absUrl } from "@/lib/tokens";
import type { FileInfo } from "@/lib/types";
import { useState } from "react";
import { toast } from "sonner";

interface FileActionsProps {
  token: string;
  file: FileInfo;
  /** False when the token lacks files:download — no signed link can be
   *  minted, so Open / Download / Copy simply do not exist. */
  canDownload?: boolean;
  canDelete?: boolean;
  onFilesChanged: () => Promise<void>;
}

/** Open / Download / Copy signed link / Delete for one active file.
 *  Filetype-agnostic: Open opens the signed link in a new tab — the
 *  browser plays video/audio/PDF/images inline and downloads the rest. */
export function FileActions({
  token,
  file: f,
  canDownload = true,
  canDelete = true,
  onFilesChanged,
}: FileActionsProps) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };

  const open = (download: boolean) =>
    run(async () => {
      const res = await mintDownloadUrl(token, f.file_id);
      window.open(download ? `${res.download_url}&download=1` : absUrl(res.download_url), "_blank");
    });

  const copyLink = () =>
    run(async () => {
      const res = await mintDownloadUrl(token, f.file_id);
      const url = absUrl(res.download_url);
      if (!navigator.clipboard?.writeText) {
        window.prompt(`Copy the signed link (expires ${fmtTime(res.expires_at)}):`, url);
        return;
      }
      await navigator.clipboard.writeText(url);
      setCopied(true);
      toast.success(`Signed link copied — expires ${fmtTime(res.expires_at)}`);
      window.setTimeout(() => setCopied(false), 1500);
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
          <Button size="sm" variant="secondary" onClick={() => void copyLink()} disabled={busy}>
            {copied ? (
              "Copied"
            ) : (
              <>
                <span className="sm:hidden">Copy link</span>
                <span className="hidden sm:inline">Copy signed link</span>
              </>
            )}
          </Button>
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

import { ShareAction } from "@/components/ShareDialog";
import { Button } from "@/components/ui/button";
import { api, mintDownloadAlias, mintDownloadUrl, revokeAlias } from "@/lib/api";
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

/** Open / Download / Share / Delete for one active file.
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

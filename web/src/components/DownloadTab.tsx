import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api, mintDownloadUrl } from "@/lib/api";
import { fmtBytes, fmtTime } from "@/lib/format";
import { absUrl } from "@/lib/tokens";
import type { FileInfo } from "@/lib/types";
import { useMemo, useState } from "react";
import { toast } from "sonner";

interface DownloadTabProps {
  token: string;
  files: FileInfo[];
  filesCursor: string | null;
  filesError: string | null;
  onRefresh: () => void;
  onNextPage: () => void;
  onFilesChanged: () => Promise<void>;
}

export function DownloadTab({
  token,
  files,
  filesCursor,
  filesError,
  onRefresh,
  onNextPage,
  onFilesChanged,
}: DownloadTabProps) {
  const [query, setQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const shown = useMemo(() => {
    const q = query.toLowerCase();
    return files.filter((f) => !q || f.filename.toLowerCase().includes(q));
  }, [files, query]);

  const withBusy = async (fileId: string, run: () => Promise<void>) => {
    setBusyId(fileId);
    try {
      await run();
    } finally {
      setBusyId(null);
    }
  };

  // Filetype-agnostic: Open opens the signed link in a new tab — the
  // browser plays video/audio/PDF/images inline and downloads the rest.
  const openFile = (f: FileInfo) =>
    withBusy(f.file_id, async () => {
      const res = await mintDownloadUrl(token, f.file_id);
      window.open(absUrl(res.download_url), "_blank");
    });

  const downloadFile = (f: FileInfo) =>
    withBusy(f.file_id, async () => {
      const res = await mintDownloadUrl(token, f.file_id);
      window.open(`${res.download_url}&download=1`, "_blank");
    });

  const copySignedLink = (f: FileInfo) =>
    withBusy(f.file_id, async () => {
      const res = await mintDownloadUrl(token, f.file_id);
      const url = absUrl(res.download_url);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        window.prompt("Copy the signed link:", url);
        return;
      }
      setCopiedId(f.file_id);
      toast.success("Signed link copied");
      window.setTimeout(() => setCopiedId((cur) => (cur === f.file_id ? null : cur)), 1500);
    });

  const deleteFile = (f: FileInfo) => {
    if (
      !window.confirm(
        `Delete ${f.filename}? This is a logical delete; Telegram cleanup runs as a background job.`,
      )
    ) {
      return;
    }
    void withBusy(f.file_id, async () => {
      const res = await api<{ cleanup_job_id?: string }>(
        token,
        `/api/files/${encodeURIComponent(f.file_id)}`,
        {
          method: "DELETE",
        },
      );
      toast.success(`Deleting. Cleanup job: ${res.cleanup_job_id ?? "?"}`);
      await onFilesChanged();
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Download</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Browse files, open a file in the browser, get a signed link, or delete a file (logical
          delete immediately; Telegram cleanup runs as a background job).
        </p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={onRefresh}>Refresh files</Button>
          <Input
            placeholder="Filter by filename…"
            className="min-w-40 flex-1"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {filesError ? (
          <Alert variant="destructive">
            <AlertDescription>{filesError}</AlertDescription>
          </Alert>
        ) : null}
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Filename</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Chunks</TableHead>
                <TableHead>Created</TableHead>
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-muted-foreground">
                    No files yet.
                  </TableCell>
                </TableRow>
              ) : (
                shown.map((f) => (
                  <TableRow key={f.file_id}>
                    <TableCell>
                      <div className="font-medium break-words">{f.filename}</div>
                      <div className="text-xs text-muted-foreground break-all">{f.file_id}</div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{fmtBytes(f.size_bytes)}</TableCell>
                    <TableCell>{f.chunk_count}</TableCell>
                    <TableCell className="whitespace-nowrap">{fmtTime(f.created_at)}</TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          size="sm"
                          onClick={() => void openFile(f)}
                          disabled={busyId === f.file_id}
                        >
                          Open
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void downloadFile(f)}
                          disabled={busyId === f.file_id}
                        >
                          Download
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void copySignedLink(f)}
                          disabled={busyId === f.file_id}
                        >
                          {copiedId === f.file_id ? "Copied" : "Copy signed link"}
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive"
                          onClick={() => deleteFile(f)}
                          disabled={busyId === f.file_id}
                        >
                          Delete
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
        {filesCursor ? (
          <Button variant="secondary" onClick={onNextPage}>
            Next page
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

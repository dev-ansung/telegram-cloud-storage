import { FileTypeIcon } from "@/components/FileTypeIcon";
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
import { fileKind } from "@/lib/file-kind";
import { fmtBytes, fmtDate } from "@/lib/format";
import { absUrl } from "@/lib/tokens";
import type { FileInfo } from "@/lib/types";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

type SortKey = "name" | "size" | "uploaded";
type SortDir = "asc" | "desc";

interface SortState {
  key: SortKey;
  dir: SortDir;
}

interface DownloadTabProps {
  token: string;
  files: FileInfo[];
  filesCursor: string | null;
  filesError: string | null;
  onRefresh: () => void;
  onNextPage: () => void;
  onFilesChanged: () => Promise<void>;
}

function SortHead({
  label,
  sortKey,
  sort,
  onSort,
  align = "left",
  className,
}: {
  label: string;
  sortKey: SortKey;
  sort: SortState;
  onSort: (key: SortKey) => void;
  align?: "left" | "right";
  className?: string;
}) {
  const active = sort.key === sortKey;
  const Icon = active ? (sort.dir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <TableHead className={className}>
      <Button
        variant="ghost"
        size="sm"
        className={align === "right" ? "-mr-2 h-8 px-2 font-medium" : "-ml-2 h-8 px-2 font-medium"}
        aria-label={`Sort by ${label.toLowerCase()}`}
        onClick={() => onSort(sortKey)}
      >
        {label}
        <Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
      </Button>
    </TableHead>
  );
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
  const [sort, setSort] = useState<SortState>({ key: "uploaded", dir: "desc" });

  // Client-side sort over the files already loaded. The API is
  // cursor-paginated, so this never claims to sort unloaded pages.
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = files.filter((f) => !q || f.filename.toLowerCase().includes(q));
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      if (sort.key === "name") return dir * a.filename.localeCompare(b.filename);
      if (sort.key === "size") return dir * (a.size_bytes - b.size_bytes);
      return dir * (Date.parse(a.created_at) - Date.parse(b.created_at));
    });
  }, [files, query, sort]);

  const toggleSort = (key: SortKey) => {
    setSort((cur) => {
      if (cur.key === key) return { key, dir: cur.dir === "asc" ? "desc" : "asc" };
      return { key, dir: key === "name" ? "asc" : "desc" };
    });
  };

  const countText =
    shown.length === files.length
      ? `${files.length} file${files.length === 1 ? "" : "s"}`
      : `${shown.length} of ${files.length} files`;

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
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={onRefresh}>Refresh files</Button>
          <Input
            placeholder="Filter by filename…"
            className="min-w-40 flex-1"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className="text-sm text-muted-foreground">{countText}</span>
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
                <SortHead label="Name" sortKey="name" sort={sort} onSort={toggleSort} />
                <TableHead className="hidden md:table-cell">Type</TableHead>
                <SortHead
                  label="Size"
                  sortKey="size"
                  sort={sort}
                  onSort={toggleSort}
                  align="right"
                  className="text-right"
                />
                <SortHead
                  label="Uploaded"
                  sortKey="uploaded"
                  sort={sort}
                  onSort={toggleSort}
                  className="hidden sm:table-cell"
                />
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-muted-foreground">
                    {files.length === 0 ? "No files yet." : "No files match your filter."}
                  </TableCell>
                </TableRow>
              ) : (
                shown.map((f) => {
                  const kind = fileKind(f.filename, f.mime_type);
                  return (
                    <TableRow key={f.file_id}>
                      <TableCell>
                        <div className="flex min-w-0 items-center gap-2">
                          <FileTypeIcon kind={kind} />
                          <span
                            className="max-w-36 truncate font-medium sm:max-w-64"
                            title={f.filename}
                          >
                            {f.filename}
                          </span>
                        </div>
                        <div className="mt-0.5 pl-6 text-xs text-muted-foreground sm:hidden">
                          {kind.label} · {fmtDate(f.created_at)}
                        </div>
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap md:table-cell">
                        {kind.label}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right">
                        {fmtBytes(f.size_bytes)}
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap sm:table-cell">
                        {fmtDate(f.created_at)}
                      </TableCell>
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
                            {copiedId === f.file_id ? (
                              "Copied"
                            ) : (
                              <>
                                <span className="sm:hidden">Copy link</span>
                                <span className="hidden sm:inline">Copy signed link</span>
                              </>
                            )}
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
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {filesCursor ? (
            <Button variant="secondary" onClick={onNextPage}>
              Next page
            </Button>
          ) : null}
          {filesCursor ? (
            <p className="text-xs text-muted-foreground">
              Sorting applies to the files loaded on this page.
            </p>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

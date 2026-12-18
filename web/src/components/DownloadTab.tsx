import { FileActions } from "@/components/FileActions";
import { FileTypeIcon } from "@/components/FileTypeIcon";
import { SortHead, type SortState } from "@/components/SortHead";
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
import { fileKind } from "@/lib/file-kind";
import { fmtBytes, fmtDate } from "@/lib/format";
import type { FileInfo } from "@/lib/types";
import { useMemo, useState } from "react";

type SortKey = "name" | "size" | "uploaded";

interface DownloadTabProps {
  token: string;
  files: FileInfo[];
  filesCursor: string | null;
  filesError: string | null;
  onRefresh: () => void;
  onNextPage: () => void;
  onFilesChanged: () => Promise<void>;
  /** False when the token lacks files:download — listing only, no signed links. */
  canDownload?: boolean;
  /** False when the token lacks files:delete — the button simply does not exist. */
  canDelete?: boolean;
  /** Root page: plain "Files" heading, no admin explanation. */
  simple?: boolean;
}

export function DownloadTab({
  token,
  files,
  filesCursor,
  filesError,
  onRefresh,
  onNextPage,
  onFilesChanged,
  canDownload = true,
  canDelete = true,
  simple = false,
}: DownloadTabProps) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortState<SortKey>>({ key: "uploaded", dir: "desc" });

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

  return (
    <Card>
      <CardHeader>
        <CardTitle>{simple ? "Files" : "Download"}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {simple ? null : (
          <p className="text-sm text-muted-foreground">
            Browse files, open a file in the browser, get a signed link, or delete a file (logical
            delete immediately; Telegram cleanup runs as a background job).
          </p>
        )}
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
                          <FileActions
                            token={token}
                            file={f}
                            canDownload={canDownload}
                            canDelete={canDelete}
                            onFilesChanged={onFilesChanged}
                          />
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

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
import { RefreshCw } from "lucide-react";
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
    (shown.length === files.length
      ? `${files.length} file${files.length === 1 ? "" : "s"}`
      : `${shown.length} of ${files.length} files`) + (filesCursor ? " loaded" : "");

  return (
    <Card>
      <CardHeader>
        <CardTitle>{simple ? "Files" : "Download"}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={onRefresh}>
            <RefreshCw aria-hidden="true" />
            Refresh files
          </Button>
          <Input
            placeholder="Filter by filename…"
            className="min-w-40 flex-1"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className="rounded-full bg-secondary px-2.5 py-1 text-xs font-semibold text-secondary-foreground">
            {countText}
          </span>
        </div>
        {filesError ? (
          <Alert variant="destructive">
            <AlertDescription>{filesError}</AlertDescription>
          </Alert>
        ) : null}
        {/* Below lg the table's min-content (~780px with the action
            buttons) cannot fit, so each row stacks: name + size on the
            first line, actions full-width below. lg and up is the
            plain table. */}
        <div className="overflow-x-auto rounded-xl border border-border/80">
          <Table className="max-lg:block">
            <TableHeader className="max-lg:block">
              <TableRow className="max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto]">
                <SortHead label="Name" sortKey="name" sort={sort} onSort={toggleSort} />
                <TableHead className="hidden lg:table-cell">Type</TableHead>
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
                  className="hidden lg:table-cell"
                />
                <TableHead className="max-lg:hidden">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="max-lg:block">
              {shown.length === 0 ? (
                <TableRow className="max-lg:block">
                  <TableCell colSpan={5} className="text-muted-foreground max-lg:block">
                    {files.length === 0 ? "No files yet." : "No files match your filter."}
                  </TableCell>
                </TableRow>
              ) : (
                shown.map((f) => {
                  const kind = fileKind(f.filename, f.mime_type);
                  return (
                    <TableRow
                      key={f.file_id}
                      className="max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto]"
                    >
                      <TableCell className="min-w-0">
                        <div className="flex min-w-0 items-center gap-3">
                          <FileTypeIcon kind={kind} />
                          <span
                            className="min-w-0 truncate font-medium lg:max-w-52"
                            title={f.filename}
                          >
                            {f.filename}
                          </span>
                        </div>
                        <div className="mt-1 truncate pl-12 text-xs text-muted-foreground lg:hidden">
                          {kind.label} · {fmtDate(f.created_at)}
                        </div>
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap lg:table-cell">
                        {kind.label}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right max-lg:self-center">
                        {fmtBytes(f.size_bytes)}
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap lg:table-cell">
                        {fmtDate(f.created_at)}
                      </TableCell>
                      <TableCell className="max-lg:col-span-2 max-lg:pt-0">
                        <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap xl:flex-nowrap xl:justify-end">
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
              Load more
            </Button>
          ) : null}
          {filesCursor ? (
            <p className="text-xs text-muted-foreground">
              Filter and sort cover loaded files only.
            </p>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

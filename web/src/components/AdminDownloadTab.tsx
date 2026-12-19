import { FileActions } from "@/components/FileActions";
import { FileDetailDrawer } from "@/components/FileDetailDrawer";
import { FileTypeIcon } from "@/components/FileTypeIcon";
import { Pager } from "@/components/Pager";
import { SortHead, type SortState } from "@/components/SortHead";
import type { AdminFilesPage } from "@/components/admin-file-types";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api } from "@/lib/api";
import { fileKind } from "@/lib/file-kind";
import { fmtBytes, fmtDate } from "@/lib/format";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

type SortKey = "name" | "size" | "uploaded";
const PAGE_SIZE = 25;

/** Dashboard file table: real server-side pages — filter and sort apply
 *  across every file, not just the ones already loaded. Root only; the
 *  simple page keeps its cursor list. */
export function AdminDownloadTab({
  token,
  onChanged,
}: { token: string; onChanged: () => Promise<void> }) {
  const [data, setData] = useState<AdminFilesPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<SortState<SortKey>>({ key: "uploaded", dir: "desc" });
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedQuery(query.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  const load = useCallback(async () => {
    if (!token) return;
    const params = new URLSearchParams({
      page: String(page),
      page_size: String(PAGE_SIZE),
      sort: sort.key,
      dir: sort.dir,
      include_deleted: includeDeleted ? "1" : "0",
    });
    if (appliedQuery) params.set("q", appliedQuery);
    try {
      setError(null);
      const res = await api<AdminFilesPage>(token, `/api/admin/files?${params}`);
      setData(res);
      if (page > res.total_pages) setPage(res.total_pages);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [token, page, sort, appliedQuery, includeDeleted]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleSort = (key: SortKey) => {
    setSort((cur) =>
      cur.key === key
        ? { key, dir: cur.dir === "asc" ? "desc" : "asc" }
        : { key, dir: key === "name" ? "asc" : "desc" },
    );
    setPage(1);
  };

  const files = data?.files ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Download</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => void load()}>
            <RefreshCw aria-hidden="true" />
            Refresh files
          </Button>
          <Input
            placeholder="Filter by filename…"
            className="min-w-40 flex-1"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="flex items-center gap-2">
            <Checkbox
              id="show-deleted"
              checked={includeDeleted}
              onCheckedChange={(v) => {
                setIncludeDeleted(v === true);
                setPage(1);
              }}
            />
            <Label htmlFor="show-deleted" className="text-sm font-normal text-muted-foreground">
              Show deleted
            </Label>
          </div>
        </div>
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {/* Below lg the table's min-content cannot fit, so each row
            stacks: name + size first, actions full-width below (same
            pattern as DownloadTab). lg and up is the plain table. */}
        <div className="overflow-x-auto rounded-xl border border-border/80">
          <Table className="max-lg:block">
            <TableHeader className="max-lg:block">
              <TableRow className="max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto]">
                <SortHead label="Name" sortKey="name" sort={sort} onSort={toggleSort} />
                {/* Type only when there is room to spare: the icon and the
                  extension already say it, and the width is better
                  spent on the filename and one line of actions. */}
                <TableHead className="hidden 2xl:table-cell">Type</TableHead>
                <SortHead
                  label="Size"
                  sortKey="size"
                  sort={sort}
                  onSort={toggleSort}
                  align="right"
                  className="text-right"
                />
                <TableHead className="hidden text-right lg:table-cell">Chunks</TableHead>
                <TableHead className="hidden lg:table-cell">Bots</TableHead>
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
              {files.length === 0 ? (
                <TableRow className="max-lg:block">
                  <TableCell colSpan={7} className="text-muted-foreground max-lg:block">
                    {appliedQuery ? "No files match your filter." : "No files yet."}
                  </TableCell>
                </TableRow>
              ) : (
                files.map((f) => {
                  const kind = fileKind(f.filename, f.mime_type);
                  return (
                    <TableRow
                      key={f.file_id}
                      className="max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto]"
                    >
                      <TableCell className="min-w-0">
                        <div className="flex min-w-0 items-center gap-3">
                          <FileTypeIcon kind={kind} />
                          <button
                            type="button"
                            className="min-w-0 truncate text-left font-medium hover:underline lg:max-w-36 xl:max-w-44 min-[87.5rem]:max-w-64"
                            title={f.filename}
                            onClick={() => setDetailId(f.file_id)}
                          >
                            {f.filename}
                          </button>
                          {f.status !== "active" ? (
                            <Badge variant="destructive">{f.status}</Badge>
                          ) : null}
                        </div>
                        <div className="mt-1 truncate pl-12 text-xs text-muted-foreground lg:hidden">
                          {kind.label} · {fmtDate(f.created_at)}
                        </div>
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap 2xl:table-cell">
                        {kind.label}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right max-lg:self-center">
                        {fmtBytes(f.size_bytes)}
                      </TableCell>
                      <TableCell className="hidden text-right lg:table-cell">
                        {f.chunk_count}
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap lg:table-cell">
                        {f.bot_count === 0
                          ? "—"
                          : f.bot_count === 1
                            ? (f.bot_name ?? "1 bot")
                            : `${f.bot_count} bots`}
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap lg:table-cell">
                        {fmtDate(f.created_at)}
                      </TableCell>
                      <TableCell className="max-lg:col-span-2 max-lg:pt-0">
                        <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap">
                          {f.status === "active" ? (
                            <FileActions
                              token={token}
                              file={f}
                              onFilesChanged={async () => {
                                await load();
                                await onChanged();
                              }}
                            />
                          ) : null}
                          <Button size="sm" variant="ghost" onClick={() => setDetailId(f.file_id)}>
                            Details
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
        <Pager
          page={data?.page ?? page}
          totalPages={data?.total_pages ?? 1}
          total={data?.total ?? 0}
          noun="file"
          onPage={setPage}
        />
      </CardContent>
      <FileDetailDrawer token={token} fileId={detailId} onClose={() => setDetailId(null)} />
    </Card>
  );
}

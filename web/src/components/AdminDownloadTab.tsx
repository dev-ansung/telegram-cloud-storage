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
        <p className="text-sm text-muted-foreground">
          Every file on this instance. Details shows the chunk map, bots, hashes, and who uploaded
          it.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => void load()}>Refresh files</Button>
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
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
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
                <TableHead className="hidden text-right md:table-cell">Chunks</TableHead>
                <TableHead className="hidden md:table-cell">Bots</TableHead>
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
              {files.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-muted-foreground">
                    {appliedQuery ? "No files match your filter." : "No files yet."}
                  </TableCell>
                </TableRow>
              ) : (
                files.map((f) => {
                  const kind = fileKind(f.filename, f.mime_type);
                  return (
                    <TableRow key={f.file_id}>
                      <TableCell>
                        <div className="flex min-w-0 items-center gap-2">
                          <FileTypeIcon kind={kind} />
                          <button
                            type="button"
                            className="max-w-36 truncate text-left font-medium hover:underline sm:max-w-56"
                            title={f.filename}
                            onClick={() => setDetailId(f.file_id)}
                          >
                            {f.filename}
                          </button>
                          {f.status !== "active" ? (
                            <Badge variant="destructive">{f.status}</Badge>
                          ) : null}
                        </div>
                        <div className="mt-0.5 pl-6 text-xs text-muted-foreground sm:hidden">
                          {kind.label} · {fmtDate(f.created_at)}
                        </div>
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap lg:table-cell">
                        {kind.label}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right">
                        {fmtBytes(f.size_bytes)}
                      </TableCell>
                      <TableCell className="hidden text-right md:table-cell">
                        {f.chunk_count}
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap md:table-cell">
                        {f.bot_count === 0
                          ? "—"
                          : f.bot_count === 1
                            ? (f.bot_name ?? "1 bot")
                            : `${f.bot_count} bots`}
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap sm:table-cell">
                        {fmtDate(f.created_at)}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1.5">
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

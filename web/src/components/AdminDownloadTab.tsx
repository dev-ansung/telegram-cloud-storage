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
import type { Owner } from "@/lib/types";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

type SortKey = "name" | "size" | "uploaded";
const PAGE_SIZE = 25;

/** Dashboard file table: real server-side pages — filter and sort apply
 *  across every owner's files, not just the ones already loaded. Admin
 *  only; the simple page keeps its own-owner cursor list. */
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
  const [owners, setOwners] = useState<Owner[]>([]);
  /** "" for everyone, an owner id, or "system" for ownerless files. */
  const [ownerFilter, setOwnerFilter] = useState("");
  const [detailId, setDetailId] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedQuery(query.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  // The owners list rides along with GET /api/tokens; one quiet fetch
  // per token is cheaper than deriving it from whichever page of files
  // happens to be loaded (which would miss owners with no rows here).
  // A failure only costs the dropdown its names — the files still load.
  useEffect(() => {
    setOwners([]);
    setOwnerFilter("");
    setPage(1);
    if (!token) return;
    let live = true;
    api<{ owners: Owner[] }>(token, "/api/tokens")
      .then((res) => live && setOwners(res.owners ?? []))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [token]);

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
    if (ownerFilter) params.set("owner_id", ownerFilter);
    try {
      setError(null);
      const res = await api<AdminFilesPage>(token, `/api/admin/files?${params}`);
      setData(res);
      if (page > res.total_pages) setPage(res.total_pages);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [token, page, sort, appliedQuery, includeDeleted, ownerFilter]);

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
          <Label htmlFor="file-owner" className="sr-only">
            Owner
          </Label>
          <select
            id="file-owner"
            className="h-10 w-44 rounded-xl border border-input bg-card px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 max-sm:min-w-0 max-sm:flex-1"
            value={ownerFilter}
            onChange={(e) => {
              setOwnerFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All owners</option>
            {owners.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
            <option value="system">System</option>
          </select>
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
                <TableHead className="hidden lg:table-cell">Owner</TableHead>
                {/* No Type column: the icon and the extension already say
                  it, and with Owner here the width is better spent on
                  the filename and one line of actions. */}
                <SortHead
                  label="Size"
                  sortKey="size"
                  sort={sort}
                  onSort={toggleSort}
                  align="right"
                  className="text-right"
                />
                {/* Chunks is drawer detail until 2xl; below that it is
                  what pushes the actions onto a second line. */}
                <TableHead className="hidden text-right 2xl:table-cell">Chunks</TableHead>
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
                    {appliedQuery || ownerFilter ? "No files match your filter." : "No files yet."}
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
                            className="min-w-0 truncate text-left font-medium hover:underline lg:max-w-36 xl:max-w-44 min-[87.5rem]:max-w-56"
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
                          {f.owner_name ?? "System"} · {kind.label} · {fmtDate(f.created_at)}
                        </div>
                      </TableCell>
                      <TableCell className="hidden lg:table-cell">
                        <span
                          className="block max-w-24 truncate 2xl:max-w-32"
                          title={f.owner_name ?? undefined}
                        >
                          {f.owner_name ?? <span className="text-muted-foreground">System</span>}
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right max-lg:self-center">
                        {fmtBytes(f.size_bytes)}
                      </TableCell>
                      <TableCell className="hidden text-right 2xl:table-cell">
                        {f.chunk_count}
                      </TableCell>
                      <TableCell className="hidden lg:table-cell">
                        <span className="block max-w-24 truncate" title={f.bot_name ?? undefined}>
                          {f.bot_count === 0
                            ? "—"
                            : f.bot_count === 1
                              ? (f.bot_name ?? "1 bot")
                              : `${f.bot_count} bots`}
                        </span>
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

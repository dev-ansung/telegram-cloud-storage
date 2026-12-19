import { Pager } from "@/components/Pager";
import type { FileMetadata } from "@/components/admin-file-types";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api } from "@/lib/api";
import { fmtBytes, fmtTime } from "@/lib/format";
import { useEffect, useState } from "react";
import { toast } from "sonner";

const CHUNKS_PER_PAGE = 50;

function copy(label: string, value: string) {
  if (!navigator.clipboard?.writeText) {
    window.prompt(`Copy ${label}:`, value);
    return;
  }
  void navigator.clipboard.writeText(value).then(() => toast.success(`${label} copied`));
}

function CopyButton({ label, value }: { label: string; value: string }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-6 px-1.5 text-xs"
      onClick={() => copy(label, value)}
    >
      Copy
    </Button>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl bg-[#f4f9fd] p-3">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd
        className="mt-0.5 flex items-center gap-1 truncate text-sm font-medium"
        title={typeof children === "string" ? children : undefined}
      >
        {children}
      </dd>
    </div>
  );
}

interface FileDetailDrawerProps {
  token: string;
  fileId: string | null;
  onClose: () => void;
}

function FileFacts({ meta }: { meta: FileMetadata }) {
  return (
    <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
      <Fact label="File id">
        <span className="truncate font-mono text-xs">{meta.file_id}</span>
        <CopyButton label="File id" value={meta.file_id} />
      </Fact>
      <Fact label="Manifest hash (not file SHA-256)">
        <span className="truncate font-mono text-xs">{meta.manifest_hash.slice(0, 16)}…</span>
        <CopyButton label="Manifest hash" value={meta.manifest_hash} />
      </Fact>
      <Fact label="Owner">
        {meta.owner_name ?? <span className="text-muted-foreground">System</span>}
      </Fact>
      <Fact label="Uploaded by">{meta.uploaded_by?.token_name ?? "—"}</Fact>
      <Fact label="Type">{meta.mime_type}</Fact>
      <Fact label="Size">{`${meta.size_bytes.toLocaleString()} bytes`}</Fact>
      <Fact label="Chunk size">{fmtBytes(meta.chunk_size)}</Fact>
      <Fact label="Bots">
        {meta.bot_count === 1 ? (meta.bot_name ?? "1 bot") : `${meta.bot_count} bots`}
      </Fact>
      <Fact label="Uploaded">{fmtTime(meta.created_at)}</Fact>
      <Fact label="Status">
        <Badge variant={meta.status === "active" ? "secondary" : "destructive"}>
          {meta.status}
        </Badge>
      </Fact>
      {meta.deleted_at ? (
        <Fact label={meta.status === "deleting" ? "Deletion started" : "Deleted"}>
          {fmtTime(meta.deleted_at)}
        </Fact>
      ) : null}
      {meta.cleanup ? (
        <Fact label="Cleanup">{`${meta.cleanup.status ?? "?"} · ${meta.cleanup.job_id}`}</Fact>
      ) : null}
    </dl>
  );
}

/** Admin-only file metadata: facts up top, paginated chunk map below. */
export function FileDetailDrawer({ token, fileId, onClose }: FileDetailDrawerProps) {
  const [meta, setMeta] = useState<FileMetadata | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  useEffect(() => {
    setMeta(null);
    setError(null);
    setPage(1);
    if (!fileId || !token) return;
    let live = true;
    api<FileMetadata>(token, `/api/files/${encodeURIComponent(fileId)}/metadata`)
      .then((res) => live && setMeta(res))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [token, fileId]);

  const chunks = meta?.chunks ?? [];
  const totalPages = Math.max(1, Math.ceil(chunks.length / CHUNKS_PER_PAGE));
  const shown = chunks.slice((page - 1) * CHUNKS_PER_PAGE, page * CHUNKS_PER_PAGE);

  return (
    <Sheet open={fileId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle className="truncate pr-8">{meta?.filename ?? "File details"}</SheetTitle>
          <SheetDescription>
            {meta
              ? `${fmtBytes(meta.size_bytes)} · ${meta.chunk_count} chunks · ${meta.status}`
              : "Loading metadata…"}
          </SheetDescription>
        </SheetHeader>
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {meta ? (
          <>
            <FileFacts meta={meta} />
            <div>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => copy("Metadata JSON", JSON.stringify(meta, null, 2))}
              >
                Copy as JSON
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-border/80">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Part</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                    <TableHead>Bot</TableHead>
                    <TableHead className="text-right">Message</TableHead>
                    <TableHead>SHA-256</TableHead>
                    <TableHead>Shared</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shown.map((c) => (
                    <TableRow key={c.part_number}>
                      <TableCell>{c.part_number}</TableCell>
                      <TableCell className="whitespace-nowrap text-right">
                        {fmtBytes(c.size_bytes)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        {c.bot_name ?? "—"}
                        {c.credential_version !== null ? (
                          <span className="text-xs text-muted-foreground">
                            {" "}
                            v{c.credential_version}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs">
                        {c.telegram_message_id}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono text-xs">
                        {c.sha256.slice(0, 12)}…
                        <CopyButton label="Chunk SHA-256" value={c.sha256} />
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {c.live_references > 1
                          ? `${c.live_references} file/upload uses`
                          : (c.physical_status ?? "—")}
                      </TableCell>
                    </TableRow>
                  ))}
                  {chunks.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="text-muted-foreground">
                        No chunk rows.
                      </TableCell>
                    </TableRow>
                  ) : null}
                </TableBody>
              </Table>
            </div>
            <Pager
              page={page}
              totalPages={totalPages}
              total={chunks.length}
              noun="chunk"
              onPage={setPage}
            />
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

import { ChunkTiles } from "@/components/LogoMark";
import { ShareAction } from "@/components/ShareDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { useUpload } from "@/hooks/useUpload";
import { mintInvitationAlias, mintUploadInvitation, revokeAlias } from "@/lib/api";
import { fmtBytes } from "@/lib/format";
import { CloudUpload } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";

interface UploadCardProps {
  token: string;
  connected: boolean;
  onUploaded: () => Promise<void>;
  /** Dashboard only: jump to the Download tab. The root page has the table below. */
  onViewDownload?: () => void;
  /** Dashboard only: a pinned bot from the Advanced section. */
  channel?: string;
  allowFailover?: boolean;
  /** Dashboard-only extras (Advanced) rendered inside the card. */
  children?: ReactNode;
}

/**
 * The one upload flow, shared by the root page and the dashboard: drop or
 * pick a file, resume an interrupted session when one is remembered, and
 * watch progress. Admin-only controls are passed in as children so the
 * root bundle never carries them.
 */
export function UploadCard({
  token,
  connected,
  onUploaded,
  onViewDownload,
  channel,
  allowFailover = true,
  children,
}: UploadCardProps) {
  const [file, setFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const { state, start, checkResume, resume, startOver, cancel, reset } = useUpload(
    token,
    async () => {
      await onUploaded();
      toast.success("Upload complete");
    },
  );
  const pickFile = (picked: File | null) => {
    if (!picked) return;
    if (!state.running) reset();
    setFile(picked);
  };
  // Picking a file that matches a remembered interrupted session (same
  // browser, within the session's 1-hour window) offers Resume.
  useEffect(() => {
    if (file && connected) void checkResume(file);
  }, [file, connected, checkResume]);
  const startUpload = () => {
    if (file) void start(file, channel || undefined, allowFailover);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Upload a file</CardTitle>
        {/* The other direction, quiet: a link someone else uploads
            through, into this token's own files. Both pages only show
            this card to a token that can create and complete uploads,
            which is exactly what minting requires. */}
        <CardAction>
          <ShareAction
            label="Request a file"
            title="Request a file"
            description="Send this link to anyone. They upload one file, no account needed, and it lands in your files."
            disabled={!connected}
            mint={async () => {
              const res = await mintUploadInvitation(token);
              return {
                url: res.request_url,
                expiresAt: res.expires_at,
                note: `One file, up to ${fmtBytes(res.max_size_bytes)}.`,
              };
            }}
            memorable={{
              mint: async () => {
                const res = await mintInvitationAlias(token);
                return {
                  alias: res.alias,
                  url: res.url,
                  expiresAt: res.expires_at,
                  note: `One file, up to ${fmtBytes(res.max_size_bytes ?? 0)}. First person to use it wins.`,
                };
              },
              revoke: (alias) => revokeAlias(token, alias),
            }}
          />
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-4">
        <Input
          id="upFile"
          type="file"
          // h-px/w-px override Input's h-9/w-full, which otherwise win
          // over sr-only and stretch this invisible input across (and
          // past) the page, giving the root page a horizontal scroll.
          className="peer sr-only h-px w-px"
          onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
        />
        <label
          htmlFor="upFile"
          className={`flex cursor-pointer flex-col items-center gap-3.5 rounded-2xl border-2 border-dashed px-6 py-9 text-center text-sm text-muted-foreground transition-colors peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/35 ${
            dragOver
              ? "border-brand bg-accent shadow-soft"
              : "border-[#9fd4ef] bg-[#f2f9fe] hover:border-brand hover:bg-[#eaf5fc]"
          }`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            pickFile(e.dataTransfer.files?.[0] ?? null);
          }}
        >
          <ChunkTiles />
          {file ? (
            <span className="max-w-full">
              <span className="block font-semibold break-words text-foreground">{file.name}</span>
              <span className="mt-1 block">
                {fmtBytes(file.size)} — click to pick a different file
              </span>
            </span>
          ) : (
            <span className="font-medium text-foreground">
              Drop a file here, or click to pick one
            </span>
          )}
        </label>
        {state.resume && file && !state.running ? (
          <div className="space-y-3 rounded-xl border border-border/80 bg-[#f7fbfe] p-4">
            <p className="text-sm">
              Interrupted upload found — {state.resume.uploadedCount} of {state.resume.totalParts}{" "}
              parts already uploaded.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => void resume(file)} disabled={!connected}>
                Resume
              </Button>
              <Button
                variant="ghost"
                className="text-muted-foreground underline"
                onClick={() => void startOver(file, channel || undefined, allowFailover)}
                disabled={!connected}
              >
                Start over
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={startUpload} disabled={!file || !connected || state.running}>
              <CloudUpload aria-hidden="true" />
              Upload
            </Button>
            <Button variant="secondary" onClick={cancel} disabled={!state.running}>
              Cancel
            </Button>
            {state.canStartOver && file && !state.running ? (
              <Button
                variant="ghost"
                className="text-muted-foreground underline"
                onClick={() => void startOver(file, channel || undefined, allowFailover)}
                disabled={!connected}
              >
                Start over
              </Button>
            ) : null}
          </div>
        )}
        {state.running || state.progress > 0 ? (
          <div className="space-y-2 rounded-xl bg-muted/70 p-3.5">
            <div className="flex justify-between gap-2 text-sm">
              <span className="truncate text-muted-foreground">{file?.name}</span>
              <span className="shrink-0 font-semibold text-primary">
                {state.progress}% of parts
              </span>
            </div>
            <Progress value={state.progress} className="w-full" />
            {state.note ? <p className="text-sm text-muted-foreground">{state.note}</p> : null}
          </div>
        ) : null}
        {state.done && !state.running ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm">Upload complete.</p>
            {onViewDownload ? (
              <Button variant="secondary" onClick={onViewDownload}>
                View in Download
              </Button>
            ) : null}
          </div>
        ) : null}
        {state.error ? (
          <Alert variant="destructive">
            <AlertDescription>{state.error}</AlertDescription>
          </Alert>
        ) : null}
        {children}
      </CardContent>
    </Card>
  );
}

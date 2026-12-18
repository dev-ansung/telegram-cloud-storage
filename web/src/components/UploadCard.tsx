import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { useUpload } from "@/hooks/useUpload";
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
      </CardHeader>
      <CardContent className="space-y-4">
        <Input
          id="upFile"
          type="file"
          className="sr-only"
          onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
        />
        <label
          htmlFor="upFile"
          className={`block cursor-pointer rounded-lg border-2 border-dashed p-8 text-center text-sm text-muted-foreground ${
            dragOver ? "border-primary bg-accent" : ""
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
          {file ? (
            <>
              <span className="block font-medium text-foreground">{file.name}</span>
              <span>
                {(file.size / 1024 / 1024).toFixed(1)} MB — click to pick a different file
              </span>
            </>
          ) : (
            "Drop a file here, or click to pick one"
          )}
        </label>
        {state.resume && file && !state.running ? (
          <div className="space-y-3 rounded-lg border p-3">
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
          <div className="space-y-1.5">
            <div className="flex justify-between gap-2 text-sm">
              <span className="truncate text-muted-foreground">{file?.name}</span>
              <span className="shrink-0 text-muted-foreground">{state.progress}%</span>
            </div>
            <Progress value={state.progress} className="w-full" />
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

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { useUpload } from "@/hooks/useUpload";
import { api } from "@/lib/api";
import type { Channel } from "@/lib/types";
import { useEffect, useState } from "react";
import { toast } from "sonner";

interface UploadTabProps {
  token: string;
  connected: boolean;
  channels: Channel[];
  onUploaded: () => Promise<void>;
  onViewDownload: () => void;
}

export function UploadTab({
  token,
  connected,
  channels,
  onUploaded,
  onViewDownload,
}: UploadTabProps) {
  const [file, setFile] = useState<File | null>(null);
  const [channel, setChannel] = useState("");
  const [allowFailover, setAllowFailover] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [lookupId, setLookupId] = useState("");
  const [lookupOut, setLookupOut] = useState<string | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);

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
    if (!file) return;
    void start(file, channel || undefined, allowFailover);
  };

  const lookup = async (complete: boolean) => {
    setLookupError(null);
    const id = lookupId.trim();
    if (!id) {
      setLookupError("Enter an upload ID.");
      return;
    }
    try {
      const out = complete
        ? await api(token, `/api/uploads/${encodeURIComponent(id)}/complete`, {
            method: "POST",
            body: {},
          })
        : await api(token, `/api/uploads/${encodeURIComponent(id)}`);
      setLookupOut(JSON.stringify(out, null, 2));
    } catch (e) {
      setLookupError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="space-y-4">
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
              <Button variant="secondary" onClick={onViewDownload}>
                View in Download
              </Button>
            </div>
          ) : null}
          {state.error ? (
            <Alert variant="destructive">
              <AlertDescription>{state.error}</AlertDescription>
            </Alert>
          ) : null}
          <details className="rounded-lg border p-3">
            <summary className="cursor-pointer text-sm font-medium">Advanced</summary>
            <div className="space-y-4 pt-4">
              <div className="space-y-1.5">
                <Label htmlFor="upChannel">
                  Bot (optional — leave blank for automatic placement)
                </Label>
                <select
                  id="upChannel"
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs outline-none"
                  value={channel}
                  onChange={(e) => setChannel(e.target.value)}
                >
                  <option value="">Automatic placement</option>
                  {channels.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} (@{c.bot_username ?? "?"})
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox
                  id="upFailover"
                  checked={allowFailover}
                  onCheckedChange={(v) => setAllowFailover(v === true)}
                />
                <Label htmlFor="upFailover" className="font-normal">
                  Allow failover to another bot if the pinned one fails
                </Label>
              </div>
            </div>
          </details>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Interrupted uploads</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            If an upload stopped part-way, look it up here to see what&apos;s missing, or finish it.
          </p>
          <details className="rounded-lg border p-3">
            <summary className="cursor-pointer text-sm font-medium">Look up an upload</summary>
            <div className="space-y-4 pt-4">
              <div className="space-y-1.5">
                <Label htmlFor="lookupId">Upload ID</Label>
                <Input
                  id="lookupId"
                  placeholder="upl_…"
                  autoComplete="off"
                  value={lookupId}
                  onChange={(e) => setLookupId(e.target.value)}
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => void lookup(false)}>
                  Look up
                </Button>
                <Button variant="secondary" onClick={() => void lookup(true)}>
                  Complete
                </Button>
              </div>
              {lookupOut ? (
                <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-3 text-xs text-zinc-100">
                  {lookupOut}
                </pre>
              ) : null}
              {lookupError ? (
                <Alert variant="destructive">
                  <AlertDescription>{lookupError}</AlertDescription>
                </Alert>
              ) : null}
            </div>
          </details>
        </CardContent>
      </Card>
    </div>
  );
}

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
import { useRef, useState } from "react";
import { toast } from "sonner";

interface UploadTabProps {
  token: string;
  connected: boolean;
  channels: Channel[];
  onUploaded: () => Promise<void>;
}

export function UploadTab({ token, connected, channels, onUploaded }: UploadTabProps) {
  const [file, setFile] = useState<File | null>(null);
  const [channel, setChannel] = useState("");
  const [allowFailover, setAllowFailover] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [lookupId, setLookupId] = useState("");
  const [lookupOut, setLookupOut] = useState<string | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { state, start, cancel } = useUpload(token, async () => {
    await onUploaded();
    toast.success("Upload complete");
  });

  const pickFile = (picked: File | null) => {
    if (picked) setFile(picked);
  };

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
          <p className="text-sm text-muted-foreground">
            Chunked into Telegram via the pool. Parts are 16 MiB, sent with a signed transfer URL,
            and the upload is completed server-side.
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="upFile">File</Label>
            <Input
              id="upFile"
              ref={fileInputRef}
              type="file"
              onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
            />
            {file ? (
              <p className="text-sm text-muted-foreground">
                Selected: {file.name} ({file.size.toLocaleString()} bytes)
              </p>
            ) : null}
          </div>
          <div
            className={`rounded-lg border-2 border-dashed p-6 text-center text-sm text-muted-foreground ${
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
            Or drop a file here
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="upChannel">Bot (optional — leave blank for automatic placement)</Label>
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
          <div className="flex flex-wrap gap-2">
            <Button onClick={startUpload} disabled={!file || !connected || state.running}>
              Start upload
            </Button>
            <Button variant="secondary" onClick={cancel} disabled={!state.running}>
              Cancel
            </Button>
          </div>
          {state.running || state.progress > 0 ? (
            <Progress value={state.progress} className="w-full" />
          ) : null}
          {state.status ? <p className="text-sm text-muted-foreground">{state.status}</p> : null}
          {state.error ? (
            <Alert variant="destructive">
              <AlertDescription>{state.error}</AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Look up an upload session</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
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
        </CardContent>
      </Card>
    </div>
  );
}

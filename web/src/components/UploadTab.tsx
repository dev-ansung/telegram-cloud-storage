import { UploadCard } from "@/components/UploadCard";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import type { Channel } from "@/lib/types";
import { useState } from "react";

interface UploadTabProps {
  token: string;
  connected: boolean;
  channels: Channel[];
  onUploaded: () => Promise<void>;
  onViewDownload: () => void;
}

/** Dashboard upload: the shared upload card plus bot pinning and lookup. */
export function UploadTab({
  token,
  connected,
  channels,
  onUploaded,
  onViewDownload,
}: UploadTabProps) {
  const [channel, setChannel] = useState("");
  const [allowFailover, setAllowFailover] = useState(true);
  const [lookupId, setLookupId] = useState("");
  const [lookupOut, setLookupOut] = useState<string | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);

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
      <UploadCard
        token={token}
        connected={connected}
        onUploaded={onUploaded}
        onViewDownload={onViewDownload}
        channel={channel}
        allowFailover={allowFailover}
      >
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
      </UploadCard>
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

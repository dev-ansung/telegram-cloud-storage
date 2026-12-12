import { AddBotDialog } from "@/components/AddBotDialog";
import { EditBotDialog } from "@/components/EditBotDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import { fmtTime } from "@/lib/format";
import type { Channel, HealthMap } from "@/lib/types";
import { useState } from "react";

interface SettingsTabProps {
  token: string;
  channels: Channel[];
  channelsError: string | null;
  health: HealthMap;
  poolStatus: string;
  refreshingPool: boolean;
  onRefreshPool: () => void;
  onToggleChannel: (channel: Channel, enabled: boolean) => Promise<void>;
  onPoolChanged: () => Promise<void>;
}

export function SettingsTab({
  token,
  channels,
  channelsError,
  health,
  poolStatus,
  refreshingPool,
  onRefreshPool,
  onToggleChannel,
  onPoolChanged,
}: SettingsTabProps) {
  const [addOpen, setAddOpen] = useState(false);
  const [editing, setEditing] = useState<Channel | null>(null);
  const [jobId, setJobId] = useState("");
  const [jobOut, setJobOut] = useState<string | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);

  const totalPriority = channels.reduce((sum, c) => sum + (c.priority || 0), 0);

  const lookupJob = async () => {
    setJobError(null);
    const id = jobId.trim();
    if (!id) {
      setJobError("Enter a cleanup job ID.");
      return;
    }
    try {
      const out = await api(token, `/api/cleanup-jobs/${encodeURIComponent(id)}`);
      setJobOut(JSON.stringify(out, null, 2));
    } catch (e) {
      setJobError(e instanceof Error ? e.message : String(e));
    }
  };

  const healthBadge = (c: Channel) => {
    const h = health[c.id];
    if (!h) return <Badge variant="secondary">Not checked</Badge>;
    if (h.failed) {
      return (
        <Badge variant="destructive" title={h.error ?? ""}>
          Check failed
        </Badge>
      );
    }
    return (
      <Badge
        variant={h.reachable ? "default" : "destructive"}
        className={h.reachable ? "bg-green-600 hover:bg-green-600" : undefined}
        title={`Last checked ${fmtTime(h.last_checked_at)}${h.error ? ` — ${h.error}` : ""}`}
      >
        {h.reachable ? "Reachable" : "Unreachable"}
      </Badge>
    );
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Bots</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Each bot posts to one private channel. Connect above to manage them.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => setAddOpen(true)}>Add bot</Button>
            <Button variant="secondary" onClick={onRefreshPool} disabled={refreshingPool}>
              Refresh
            </Button>
            <span className="text-sm text-muted-foreground">{poolStatus}</span>
          </div>
          {channelsError ? (
            <Alert variant="destructive">
              <AlertDescription>{channelsError}</AlertDescription>
            </Alert>
          ) : null}
          <div className="overflow-x-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Bot</TableHead>
                  <TableHead>Channel</TableHead>
                  <TableHead>Enabled</TableHead>
                  <TableHead>Priority</TableHead>
                  <TableHead>Health</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {channels.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="text-muted-foreground">
                      No bots yet. Use Add bot above.
                    </TableCell>
                  </TableRow>
                ) : (
                  channels.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <div className="font-medium">{c.name}</div>
                        <div className="text-xs text-muted-foreground">
                          @{c.bot_username ?? "?"}
                        </div>
                      </TableCell>
                      <TableCell className="break-all">{c.chat_id}</TableCell>
                      <TableCell>{c.enabled ? "Yes" : "No"}</TableCell>
                      <TableCell>{c.priority}</TableCell>
                      <TableCell>{healthBadge(c)}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button size="sm" variant="secondary" onClick={() => setEditing(c)}>
                            Edit bot
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-muted-foreground underline"
                            onClick={() => void onToggleChannel(c, !c.enabled)}
                          >
                            {c.enabled ? "Disable" : "Enable"}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          <p className="text-sm text-muted-foreground">
            Refresh re-loads the pool and stats, and checks every bot&apos;s health (getMe +
            getChat) — the result shows in each row&apos;s Health column.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Load balancing</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Placement weights come from bot priority: weight = priority ÷ total priority. Per-bot
            files / chunks / bytes, hash candidate order, and failover events are not exposed by the
            API, so they are shown as not available instead of invented.
          </p>
          {channels.length === 0 ? (
            <p className="text-sm text-muted-foreground">No channels yet.</p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Bot</TableHead>
                    <TableHead>Priority</TableHead>
                    <TableHead>Weight</TableHead>
                    <TableHead>Files / chunks / bytes</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {channels.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        {c.name} (@{c.bot_username ?? "?"})
                      </TableCell>
                      <TableCell>{c.priority}</TableCell>
                      <TableCell>
                        {totalPriority
                          ? `${Math.round(((c.priority || 0) / totalPriority) * 100)}%`
                          : "0%"}
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">Not available</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Cleanup job lookup</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="jobId">Cleanup job ID</Label>
            <Input
              id="jobId"
              placeholder="job_…"
              autoComplete="off"
              value={jobId}
              onChange={(e) => setJobId(e.target.value)}
            />
          </div>
          <Button variant="secondary" onClick={() => void lookupJob()}>
            Look up
          </Button>
          {jobOut ? (
            <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-3 text-xs text-zinc-100">
              {jobOut}
            </pre>
          ) : null}
          {jobError ? (
            <Alert variant="destructive">
              <AlertDescription>{jobError}</AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>

      <AddBotDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        token={token}
        onSaved={onPoolChanged}
      />
      <EditBotDialog
        channel={editing}
        onOpenChange={(next) => {
          if (!next) setEditing(null);
        }}
        token={token}
        onSaved={onPoolChanged}
      />
    </div>
  );
}

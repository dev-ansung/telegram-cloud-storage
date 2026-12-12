import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtBytes } from "@/lib/format";
import type { Stats } from "@/lib/types";

interface OverviewTabProps {
  stats: Stats | null;
  statsError: string | null;
  connected: boolean;
  onRefresh: () => void;
}

export function OverviewTab({ stats, statsError, connected, onRefresh }: OverviewTabProps) {
  const cards = [
    { label: "Files", value: stats ? String(stats.files.count) : "—" },
    { label: "Stored bytes", value: stats ? fmtBytes(stats.files.bytes) : "—" },
    {
      label: "Channels enabled / total",
      value: stats ? `${stats.channels.enabled} / ${stats.channels.total}` : "—",
    },
    { label: "Cleanup jobs queued", value: stats ? String(stats.cleanup_jobs_queued) : "—" },
    {
      label: "Cleanup jobs retry-wait",
      value: stats ? String(stats.cleanup_jobs_retry_wait) : "—",
    },
  ];
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Overview</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={onRefresh} disabled={!connected}>
              Refresh
            </Button>
            <span className="text-sm text-muted-foreground">
              {connected ? "Live stats loaded." : "Connect above to load live stats."}
            </span>
          </div>
          {statsError ? (
            <Alert variant="destructive">
              <AlertDescription>{statsError}</AlertDescription>
            </Alert>
          ) : null}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {cards.map((c) => (
              <div key={c.label} className="rounded-lg bg-muted p-3">
                <div className="text-xl font-bold">{c.value}</div>
                <div className="text-sm text-muted-foreground">{c.label}</div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Status</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm text-muted-foreground">
          <p>
            Phase 1 is live on this Worker. MCP is Phase 3 and not live yet (the endpoint returns
            501). Uploads are striped across bots with mid-upload re-placement on bot failure. This
            service is not production-ready yet — see the repo README for the release gates.
          </p>
          <p>
            Chunk size: 16 MiB (16,777,216 bytes). Files are split into 16 MiB parts, uploaded to
            Telegram bots/channels, and reassembled server-side on download.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

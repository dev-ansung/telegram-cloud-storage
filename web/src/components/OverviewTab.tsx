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
    { label: "Active files", value: stats ? String(stats.files.count) : "—" },
    { label: "Active file bytes", value: stats ? fmtBytes(stats.files.bytes) : "—" },
    {
      label: "Bots enabled / total",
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
            {connected ? null : (
              <span className="text-sm text-muted-foreground">Connect above to load stats.</span>
            )}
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
    </div>
  );
}

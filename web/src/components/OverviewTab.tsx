import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtBytes } from "@/lib/format";
import type { Stats } from "@/lib/types";
import { Bot, Files, HardDrive, ListTodo, RefreshCw, RotateCcw } from "lucide-react";

interface OverviewTabProps {
  stats: Stats | null;
  statsError: string | null;
  connected: boolean;
  onRefresh: () => void;
}

export function OverviewTab({ stats, statsError, connected, onRefresh }: OverviewTabProps) {
  const cards = [
    {
      label: "Active files",
      value: stats ? String(stats.files.count) : "—",
      icon: Files,
      tile: "bg-accent text-primary",
    },
    {
      label: "Active file bytes",
      value: stats ? fmtBytes(stats.files.bytes) : "—",
      icon: HardDrive,
      tile: "bg-accent text-primary",
    },
    {
      label: "Bots enabled / total",
      value: stats ? `${stats.channels.enabled} / ${stats.channels.total}` : "—",
      icon: Bot,
      tile: "bg-accent text-primary",
    },
    {
      label: "Cleanup jobs queued",
      value: stats ? String(stats.cleanup_jobs_queued) : "—",
      icon: ListTodo,
      tile: "bg-accent text-primary",
    },
    {
      label: "Cleanup jobs retry-wait",
      value: stats ? String(stats.cleanup_jobs_retry_wait) : "—",
      icon: RotateCcw,
      tile: "bg-accent text-primary",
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
            <Button variant="secondary" onClick={onRefresh} disabled={!connected}>
              <RefreshCw aria-hidden="true" />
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
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
            {cards.map((c) => (
              <div key={c.label} className="rounded-2xl border border-border/60 bg-[#f4f9fd] p-4">
                <span
                  aria-hidden="true"
                  className={`mb-3 flex size-9 items-center justify-center rounded-[0.7rem] ${c.tile}`}
                >
                  <c.icon className="size-4.5" />
                </span>
                <div className="text-2xl font-bold tracking-tight">{c.value}</div>
                <div className="mt-0.5 text-[0.8rem] leading-snug text-muted-foreground">
                  {c.label}
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

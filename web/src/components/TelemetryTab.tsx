import { TelemetryEventTable, TelemetrySummaryCards } from "@/components/TelemetryEventTable";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { telemetryDay, useTelemetry } from "@/hooks/useTelemetry";
import type { Channel } from "@/lib/types";

const CATEGORIES = [
  ["all", "All"],
  ["http", "API"],
  ["telegram", "Telegram"],
  ["db", "DB"],
  ["audit", "Audit"],
] as const;

interface TelemetryTabProps {
  token: string;
  connected: boolean;
  channels: Channel[];
}

function dayToggleValue(day: string): string {
  if (day === telemetryDay()) return "today";
  if (day === telemetryDay(-1)) return "yesterday";
  return "";
}

function statusText(connected: boolean, lastLoaded: string | null): string {
  if (!connected) return "Connect above to load logs.";
  return lastLoaded ? `Loaded ${lastLoaded}` : "Pick a day to load logs.";
}

export function TelemetryTab({ token, connected, channels }: TelemetryTabProps) {
  const t = useTelemetry(token, connected, channels);
  const {
    day,
    summary,
    events,
    total,
    loading,
    error,
    lastLoaded,
    category,
    setCategory,
    outcome,
    setOutcome,
    search,
    setSearch,
    botId,
    setBotId,
    expanded,
    setExpanded,
    load,
    pickDay,
    botName,
    timelineMode,
    shown,
    cards,
  } = t;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Telemetry</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-2">
            <ToggleGroup
              type="single"
              value={dayToggleValue(day)}
              onValueChange={(v) => v && pickDay(v === "today" ? telemetryDay() : telemetryDay(-1))}
              aria-label="Day"
            >
              <ToggleGroupItem value="today">Today</ToggleGroupItem>
              <ToggleGroupItem value="yesterday">Yesterday</ToggleGroupItem>
            </ToggleGroup>
            <div className="space-y-1">
              <Label htmlFor="telemetry-day">Day</Label>
              <Input
                id="telemetry-day"
                type="date"
                value={day}
                max={telemetryDay()}
                onChange={(e) => e.target.value && pickDay(e.target.value)}
                className="w-44"
              />
            </div>
            <Button onClick={() => void load(day)} disabled={!connected || loading}>
              {loading ? "Loading…" : "Refresh"}
            </Button>
            <span className="text-sm text-muted-foreground">
              {statusText(connected, lastLoaded)}
            </span>
          </div>

          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          {loading && !summary ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
              {["Events", "Errors", "API", "Telegram", "DB", "Audit"].map((label) => (
                <Skeleton key={label} className="h-16" />
              ))}
            </div>
          ) : summary ? (
            <TelemetrySummaryCards cards={cards} />
          ) : null}

          <Separator />
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              value={category}
              onValueChange={(v) => {
                if (!v) return;
                setCategory(v);
                void load(day, 0, { category: v });
              }}
              aria-label="Category"
            >
              {CATEGORIES.map(([value, label]) => (
                <ToggleGroupItem key={value} value={value}>
                  {label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <ToggleGroup
              type="single"
              value={outcome}
              onValueChange={(v) => {
                if (!v) return;
                setOutcome(v);
                void load(day, 0, { outcome: v });
              }}
              aria-label="Outcome"
            >
              <ToggleGroupItem value="all">All outcomes</ToggleGroupItem>
              <ToggleGroupItem value="ok">OK</ToggleGroupItem>
              <ToggleGroupItem value="error">Error</ToggleGroupItem>
            </ToggleGroup>
            <Label htmlFor="telemetry-bot" className="sr-only">
              Bot
            </Label>
            <select
              id="telemetry-bot"
              value={botId}
              onChange={(e) => {
                setBotId(e.target.value);
                void load(day, 0, { botId: e.target.value });
              }}
              className="h-10 rounded-xl border border-input bg-card px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25"
            >
              <option value="all">All bots</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.bot_username ?? c.name}
                </option>
              ))}
            </select>
            <Label htmlFor="telemetry-search" className="sr-only">
              Search
            </Label>
            <Input
              id="telemetry-search"
              placeholder="Search request ID or name"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void load(day)}
              className="w-64"
            />
            <Button
              variant="secondary"
              onClick={() => void load(day)}
              disabled={!connected || loading}
            >
              Apply filters
            </Button>
          </div>

          {timelineMode ? (
            <p className="text-sm text-muted-foreground">Filtered to one request.</p>
          ) : null}

          <TelemetryEventTable
            events={shown}
            loading={loading}
            expanded={expanded}
            onToggle={setExpanded}
            botName={botName}
            onRequest={(requestId) => {
              setSearch(requestId);
              setCategory("all");
              setOutcome("all");
              setBotId("all");
              void load(day, 0, {
                category: "all",
                outcome: "all",
                botId: "all",
                search: requestId,
              });
            }}
          />

          {events.length < total ? (
            <Button
              variant="secondary"
              onClick={() => void load(day, events.length)}
              disabled={loading}
            >
              Load more ({events.length} of {total})
            </Button>
          ) : total > 0 ? (
            <p className="text-sm text-muted-foreground">
              Showing {events.length} of {total} events for {day}.
            </p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

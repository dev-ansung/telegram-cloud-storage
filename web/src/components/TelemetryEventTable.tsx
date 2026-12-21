import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { TelemetryEvent } from "@/lib/types";
import { Fragment } from "react";
import { toast } from "sonner";

function categoryLabel(category: TelemetryEvent["category"]): string {
  return category === "http" ? "API" : category === "db" ? "DB" : category;
}

/**
 * The calls folded into a request row (§17), so a request that
 * retried Telegram or hit a DB error says so in the list, not only in
 * the expanded JSON. Pre-aggregation rows carry no counters and get
 * no line.
 */
function CallsLine({ event }: { event: TelemetryEvent }) {
  const n = (key: string) =>
    typeof event.detail[key] === "number" ? (event.detail[key] as number) : 0;
  const parts: string[] = [];
  if (n("db_calls") > 0) parts.push(`DB ${n("db_calls")}`);
  if (n("telegram_calls") > 0) parts.push(`Telegram ${n("telegram_calls")}`);
  const errors = n("db_errors") + n("telegram_errors");
  if (errors > 0) parts.push(`${errors} call error${errors === 1 ? "" : "s"}`);
  if (parts.length === 0) return null;
  return (
    <span className={`block ${errors > 0 ? "text-destructive" : "text-muted-foreground"}`}>
      {parts.join(" · ")}
    </span>
  );
}

/** Expanded detail in local time; the backend partition day is not shown. */
function displayEvent(event: TelemetryEvent): Record<string, unknown> {
  const { day: _partitionDay, ...rest } = event;
  return { ...rest, created_at: new Date(event.created_at).toLocaleString() };
}

interface TelemetryEventTableProps {
  events: TelemetryEvent[];
  loading: boolean;
  expanded: string | null;
  onToggle: (id: string | null) => void;
  botName: (channelId: string | null) => string;
  onRequest: (requestId: string) => void;
}

export function TelemetryEventTable({
  events: shown,
  loading,
  expanded,
  onToggle,
  botName,
  onRequest,
}: TelemetryEventTableProps) {
  return (
    <div className="overflow-x-auto rounded-xl border border-border/80">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Time</TableHead>
            <TableHead className="hidden sm:table-cell">Category</TableHead>
            <TableHead>Name</TableHead>
            <TableHead>Outcome</TableHead>
            <TableHead>Duration</TableHead>
            <TableHead className="hidden md:table-cell">Actor / bot / resource</TableHead>
            <TableHead className="hidden lg:table-cell">Request</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map((event) => (
            <Fragment key={event.id}>
              <TableRow
                onClick={() => onToggle(expanded === event.id ? null : event.id)}
                className="cursor-pointer"
              >
                <TableCell className="whitespace-nowrap text-xs">
                  {new Date(event.created_at).toLocaleTimeString()}
                </TableCell>
                <TableCell className="hidden sm:table-cell">
                  <Badge variant="secondary">{categoryLabel(event.category)}</Badge>
                </TableCell>
                <TableCell className="font-mono text-xs break-all">
                  {event.name}
                  {event.category === "db" && typeof event.detail.fingerprint === "string"
                    ? ` · ${event.detail.fingerprint}`
                    : ""}
                  <span className="block text-muted-foreground sm:hidden">
                    {categoryLabel(event.category)}
                  </span>
                  <CallsLine event={event} />
                </TableCell>
                <TableCell>
                  <Badge variant={event.outcome === "ok" ? "outline" : "destructive"}>
                    {event.status_code ?? event.outcome}
                  </Badge>
                </TableCell>
                <TableCell className="whitespace-nowrap text-xs">{event.duration_ms} ms</TableCell>
                <TableCell className="hidden max-w-48 truncate text-xs md:table-cell">
                  {event.channel_id
                    ? botName(event.channel_id)
                    : (event.actor_token_id ?? event.resource_id ?? "—")}
                </TableCell>
                <TableCell className="hidden lg:table-cell">
                  <button
                    type="button"
                    className="font-mono text-xs underline"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequest(event.request_id);
                    }}
                  >
                    {event.request_id.slice(0, 8)}
                  </button>
                </TableCell>
              </TableRow>
              {expanded === event.id ? (
                <TableRow>
                  <TableCell colSpan={7} className="bg-muted/50 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono break-all">
                        Request {event.request_id} · #{event.seq}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          void navigator.clipboard?.writeText(event.request_id);
                          toast.success("Request ID copied");
                        }}
                      >
                        Copy request ID
                      </Button>
                    </div>
                    <Collapsible open>
                      <CollapsibleContent>
                        <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all">
                          {JSON.stringify(displayEvent(event), null, 2)}
                        </pre>
                      </CollapsibleContent>
                    </Collapsible>
                  </TableCell>
                </TableRow>
              ) : null}
            </Fragment>
          ))}
          {shown.length === 0 ? (
            <TableRow>
              <TableCell colSpan={7} className="text-sm text-muted-foreground">
                {loading ? "Loading logs…" : "No events match this day and filters."}
              </TableCell>
            </TableRow>
          ) : null}
        </TableBody>
      </Table>
    </div>
  );
}

export function TelemetrySummaryCards({ cards }: { cards: Array<[string, number]> }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
      {cards.map(([label, value]) => (
        <div key={label} className="rounded-2xl border border-border/60 bg-[#f4f9fd] p-4">
          <div
            className={`text-2xl font-bold tracking-tight ${label === "Errors" && value > 0 ? "text-destructive" : ""}`}
          >
            {value}
          </div>
          <div className="mt-0.5 text-[0.8rem] text-muted-foreground">{label}</div>
        </div>
      ))}
    </div>
  );
}

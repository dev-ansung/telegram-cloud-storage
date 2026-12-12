import { api } from "@/lib/api";
import type { Channel, TelemetryEvent, TelemetryEventsPage, TelemetrySummary } from "@/lib/types";
import { useCallback, useEffect, useRef, useState } from "react";

const PAGE = 100;

/** Browser-local calendar day, YYYY-MM-DD. Telemetry is viewed in
 * local time; the server only uses UTC partitions internally. */
export function localDay(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const date = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${month}-${date}`;
}

/** Local-midnight to next-local-midnight instants for a local day.
 * Constructing both ends as local dates handles DST transitions. */
function localDayRange(day: string): { from: string; to: string } {
  const [year = 1970, month = 1, date = 1] = day.split("-").map(Number);
  return {
    from: new Date(year, month - 1, date).toISOString(),
    to: new Date(year, month - 1, date + 1).toISOString(),
  };
}

function dayParams(day: string): URLSearchParams {
  const { from, to } = localDayRange(day);
  return new URLSearchParams({ day, from, to });
}

function eventParams(
  day: string,
  offset: number,
  category: string,
  outcome: string,
  botId: string,
  search: string,
): URLSearchParams {
  const params = dayParams(day);
  params.set("limit", String(PAGE));
  params.set("offset", String(offset));
  if (category === "audit") params.set("audit", "1");
  else if (category !== "all") params.set("category", category);
  if (outcome !== "all") params.set("outcome", outcome);
  if (botId !== "all") params.set("channel_id", botId);
  const q = search.trim();
  if (q) {
    if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(q)) params.set("request_id", q);
    else params.set("name", q);
  }
  return params;
}

export function useTelemetry(token: string, connected: boolean, channels: Channel[]) {
  const [day, setDay] = useState(() => localDay());
  const [summary, setSummary] = useState<TelemetrySummary | null>(null);
  const [events, setEvents] = useState<TelemetryEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastLoaded, setLastLoaded] = useState<string | null>(null);
  const [category, setCategory] = useState<string>("all");
  const [outcome, setOutcome] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [botId, setBotId] = useState("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const booted = useRef(false);

  const load = useCallback(
    async (
      nextDay: string,
      offset = 0,
      overrides?: { category?: string; outcome?: string; botId?: string; search?: string },
    ) => {
      if (!token) return;
      setLoading(true);
      setError(null);
      const params = eventParams(
        nextDay,
        offset,
        overrides?.category ?? category,
        overrides?.outcome ?? outcome,
        overrides?.botId ?? botId,
        overrides?.search ?? search,
      );
      try {
        const [sum, page] = await Promise.all([
          api<TelemetrySummary>(token, `/api/telemetry/summary?${dayParams(nextDay).toString()}`),
          api<TelemetryEventsPage>(token, `/api/telemetry/events?${params.toString()}`),
        ]);
        setSummary(sum);
        setTotal(page.total);
        setEvents((prev) => (offset === 0 ? page.events : prev.concat(page.events)));
        setLastLoaded(new Date().toLocaleTimeString());
      } catch {
        setError("Logs for that day could not be loaded. Check the connection and try Refresh.");
        if (offset === 0) {
          setSummary(null);
          setEvents([]);
          setTotal(0);
        }
      } finally {
        setLoading(false);
      }
    },
    [token, category, outcome, search, botId],
  );

  useEffect(() => {
    if (!connected || booted.current) return;
    booted.current = true;
    void load(localDay());
  }, [connected, load]);

  const pickDay = (next: string) => {
    setDay(next);
    setExpanded(null);
    void load(next);
  };

  const botName = (channelId: string | null): string => {
    if (!channelId) return "—";
    const channel = channels.find((c) => c.id === channelId);
    return channel ? (channel.bot_username ?? channel.name) : channelId.slice(0, 12);
  };

  const timelineMode = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(search.trim());
  const shown = timelineMode ? [...events].sort((a, b) => a.seq - b.seq) : events;
  const errors = summary ? summary.total - (summary.by_outcome.ok ?? 0) : 0;
  const cards = summary
    ? [
        ["Events", summary.total],
        ["Errors", errors],
        ["API requests", summary.by_category.http ?? 0],
        ["Telegram calls", summary.by_category.telegram ?? 0],
        ["DB calls", summary.db_calls],
        ["Audit changes", summary.audit_events],
      ]
    : [];

  return {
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
    cards: cards as Array<[string, number]>,
  };
}

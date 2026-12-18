import { api } from "@/lib/api";
import type { Channel, TelemetryEvent, TelemetryEventsPage, TelemetrySummary } from "@/lib/types";
import { useCallback, useEffect, useRef, useState } from "react";

const PAGE = 100;

/** Backend telemetry day (UTC internally; event times render local). */
export function telemetryDay(offsetDays = 0): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function eventParams(
  day: string,
  offset: number,
  category: string,
  outcome: string,
  botId: string,
  search: string,
): URLSearchParams {
  const params = new URLSearchParams({ day, limit: String(PAGE), offset: String(offset) });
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
  const [day, setDay] = useState(() => telemetryDay());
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
          api<TelemetrySummary>(token, `/api/telemetry/summary?day=${nextDay}`),
          api<TelemetryEventsPage>(token, `/api/telemetry/events?${params.toString()}`),
        ]);
        setSummary(sum);
        setTotal(page.total);
        setEvents((prev) => (offset === 0 ? page.events : prev.concat(page.events)));
        setLastLoaded(new Date().toLocaleTimeString());
      } catch (e) {
        setError(`Logs could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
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
    void load(telemetryDay());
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
  // error outcome only — disconnected clients are not errors.
  const errors = summary ? (summary.by_outcome.error ?? 0) : 0;
  const cards = summary
    ? [
        ["Events", summary.total],
        ["Errors", errors],
        ["API requests", summary.by_category.http ?? 0],
        ["Telegram calls", summary.by_category.telegram ?? 0],
        ["DB calls", summary.db_calls],
        ["Audit events", summary.audit_events],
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

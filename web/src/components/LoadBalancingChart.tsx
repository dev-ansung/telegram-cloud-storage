import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import type { Channel } from "@/lib/types";
import { useEffect, useMemo, useState } from "react";
import { Cell, LabelList, Pie, PieChart } from "recharts";
import { toast } from "sonner";

// Single-color pie: every slice the same gray (the Recharts default),
// set explicitly so a library bump can't silently change it.
const SLICE_COLOR = "#808080";

interface Slice {
  key: string;
  bot: string;
  priority: number;
  weight: number;
  channel: Channel;
}

function formatWeight(weight: number): string {
  const rounded = Math.round(weight * 10) / 10;
  return `${rounded}%`;
}

/** Priority must be an integer in the server's 1–1000 range, or null. */
function parsePriority(text: string): number | null {
  const value = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > 1000) return null;
  return value;
}

/**
 * Placement-weight pie: one slice per bot, sized by priority ÷ total
 * priority, every slice the same gray (the bot is identified by the
 * legend and tooltip, not by color). This is where the NEXT upload
 * goes — not the actual stored distribution, which the API does not
 * expose.
 *
 * Priority is edited inline in the legend under the chart: typing a valid
 * value updates the pie immediately (optimistic), and it is saved with
 * PATCH /api/channels/:id when the input commits (blur or Enter). A failed
 * save reverts the row to the server value and shows the error.
 */
export function LoadBalancingChart({
  channels,
  token,
  onPrioritySaved,
}: {
  channels: Channel[];
  token: string;
  onPrioritySaved: () => Promise<void>;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(channels.map((c) => [c.id, String(c.priority || 100)])),
  );
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  // Keep the inputs in sync with the server, except the row being edited.
  useEffect(() => {
    setDrafts((prev) => {
      const next = { ...prev };
      for (const c of channels) {
        if (c.id !== focusedId) next[c.id] = String(c.priority || 100);
      }
      return next;
    });
  }, [channels, focusedId]);

  // Effective priorities: the typed value while it is valid, else the
  // server value — so the pie never shows a broken state mid-edit.
  const effective = useMemo(() => {
    const priorities = new Map<string, number>();
    for (const c of channels) {
      const parsed = parsePriority(drafts[c.id] ?? "");
      priorities.set(c.id, (parsed ?? c.priority) || 0);
    }
    // Disabled bots take no new parts, so they carry no weight.
    const total = channels.reduce(
      (sum, c) => sum + (c.enabled ? (priorities.get(c.id) ?? 0) : 0),
      0,
    );
    return { priorities, total };
  }, [channels, drafts]);

  const slices = useMemo<Slice[]>(
    () =>
      channels.map((c) => {
        const priority = effective.priorities.get(c.id) ?? 0;
        return {
          key: c.id,
          bot: c.bot_username ? `@${c.bot_username}` : c.name,
          priority,
          weight: c.enabled && effective.total > 0 ? (priority / effective.total) * 100 : 0,
          channel: c,
        };
      }),
    [channels, effective],
  );

  const config = useMemo<ChartConfig>(
    () => Object.fromEntries(slices.map((s) => [s.key, { label: s.bot, color: SLICE_COLOR }])),
    [slices],
  );

  const commit = async (channel: Channel) => {
    const text = drafts[channel.id] ?? "";
    const parsed = parsePriority(text);
    if (parsed === null) {
      setDrafts((prev) => ({ ...prev, [channel.id]: String(channel.priority || 100) }));
      toast.error("Priority must be a number from 1 to 1000.");
      return;
    }
    if (parsed === channel.priority) {
      setDrafts((prev) => ({ ...prev, [channel.id]: String(parsed) }));
      return;
    }
    setSavingId(channel.id);
    try {
      await api(token, `/api/channels/${encodeURIComponent(channel.id)}`, {
        method: "PATCH",
        body: { priority: parsed },
      });
      await onPrioritySaved();
    } catch (e) {
      setDrafts((prev) => ({ ...prev, [channel.id]: String(channel.priority || 100) }));
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingId((prev) => (prev === channel.id ? null : prev));
    }
  };

  if (effective.total <= 0) {
    return <p className="text-sm text-muted-foreground">Nothing takes new parts — enable a bot.</p>;
  }

  return (
    <div className="space-y-4">
      <ChartContainer config={config} className="mx-auto aspect-square max-h-[260px]">
        <PieChart accessibilityLayer>
          <ChartTooltip
            content={
              <ChartTooltipContent
                nameKey="bot"
                formatter={(value, name) => (
                  <div className="flex w-full items-center justify-between gap-4">
                    <span className="text-muted-foreground">{name}</span>
                    <span className="font-mono font-medium tabular-nums">
                      {formatWeight(Number(value))}
                    </span>
                  </div>
                )}
              />
            }
          />
          <Pie
            data={slices.filter((s) => s.weight > 0)}
            dataKey="weight"
            nameKey="bot"
            stroke="var(--card)"
            strokeWidth={2}
            fill={SLICE_COLOR}
          >
            {slices
              .filter((s) => s.weight > 0)
              .map((s) => (
                <Cell key={s.key} fill={SLICE_COLOR} />
              ))}
            <LabelList
              dataKey="weight"
              position="outside"
              className="fill-foreground text-xs font-medium"
              stroke="none"
              formatter={(value: unknown) => formatWeight(typeof value === "number" ? value : 0)}
            />
          </Pie>
        </PieChart>
      </ChartContainer>
      <ul className="space-y-2">
        {slices.map((s) => (
          <li key={s.key} className="flex items-center gap-2 text-sm">
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
              style={{ backgroundColor: SLICE_COLOR }}
            />
            <span className="font-medium">{s.bot}</span>
            {s.channel.enabled ? null : (
              <span className="text-xs text-muted-foreground">disabled</span>
            )}
            <span className="text-muted-foreground">priority</span>
            <Input
              inputMode="numeric"
              autoComplete="off"
              aria-label={`Priority for ${s.bot}`}
              className="h-8 w-20 text-right tabular-nums"
              value={drafts[s.key] ?? String(s.channel.priority || 100)}
              onChange={(e) => setDrafts((prev) => ({ ...prev, [s.key]: e.target.value }))}
              onFocus={() => setFocusedId(s.key)}
              onBlur={() => {
                setFocusedId(null);
                void commit(s.channel);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
            />
            {savingId === s.key ? (
              <span className="text-xs text-muted-foreground">Saving…</span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

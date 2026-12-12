import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import type { Channel } from "@/lib/types";
import { useMemo } from "react";
import { Cell, LabelList, Pie, PieChart } from "recharts";

const CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
];

interface Slice {
  key: string;
  bot: string;
  priority: number;
  weight: number;
  fill: string;
  colorVar: string;
}

function formatWeight(weight: number): string {
  const rounded = Math.round(weight * 10) / 10;
  return `${rounded}%`;
}

/**
 * Placement-weight pie: one slice per bot, sized by priority ÷ total
 * priority. This is where the NEXT upload goes — not the actual stored
 * distribution, which the API does not expose.
 */
export function LoadBalancingChart({
  channels,
  totalPriority,
}: {
  channels: Channel[];
  totalPriority: number;
}) {
  const slices = useMemo<Slice[]>(
    () =>
      channels.map((c, i) => ({
        key: c.id,
        bot: c.bot_username ? `@${c.bot_username}` : c.name,
        priority: c.priority || 0,
        weight: totalPriority > 0 ? ((c.priority || 0) / totalPriority) * 100 : 0,
        fill: `var(--color-${c.id})`,
        colorVar: CHART_COLORS[i % CHART_COLORS.length],
      })),
    [channels, totalPriority],
  );

  const config = useMemo<ChartConfig>(
    () => Object.fromEntries(slices.map((s) => [s.key, { label: s.bot, color: s.colorVar }])),
    [slices],
  );

  if (totalPriority <= 0) {
    return (
      <p className="text-sm text-muted-foreground">
        All bot priorities are zero, so no placement weights can be computed.
      </p>
    );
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
          <Pie data={slices} dataKey="weight" nameKey="bot" stroke="var(--card)" strokeWidth={2}>
            {slices.map((s) => (
              <Cell key={s.key} fill={s.fill} />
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
              style={{ backgroundColor: s.colorVar }}
            />
            <span className="font-medium">{s.bot}</span>
            <span className="text-muted-foreground">priority {s.priority}</span>
            <span className="ml-auto font-mono tabular-nums">{formatWeight(s.weight)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import type { Channel, TelegramError } from "@/lib/types";
import { useCallback, useEffect, useState } from "react";

/**
 * The one failure history D1 keeps (§17): Bot API calls that exhausted
 * their retries. Everything else — requests, status, cron — is in
 * Cloudflare, so this card stays a short list under Bots, not a tab.
 */
export function TelegramErrorsCard({ token, channels }: { token: string; channels: Channel[] }) {
  const [errors, setErrors] = useState<TelegramError[] | null>(null);
  const [available, setAvailable] = useState(true);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const out = await api<{ available: boolean; errors: TelegramError[] }>(
        token,
        "/api/telegram-errors?limit=20",
      );
      setAvailable(out.available);
      setErrors(out.errors);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const botName = (id: string | null) =>
    id === null ? "—" : (channels.find((c) => c.id === id)?.name ?? id);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Recent Telegram errors</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Bot calls that still failed after retries, kept 30 days. Requests, status, and cron
          history are in Cloudflare Workers Logs.
        </p>
        {failed ? (
          <p className="text-sm text-muted-foreground">Couldn&apos;t load Telegram errors.</p>
        ) : !available ? (
          <p className="text-sm text-muted-foreground">
            Migration 0012 hasn&apos;t been applied yet.
          </p>
        ) : errors === null ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : errors.length === 0 ? (
          <p className="text-sm text-muted-foreground">No Telegram errors recorded.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border/80">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Bot</TableHead>
                  <TableHead>Call</TableHead>
                  <TableHead>Error</TableHead>
                  <TableHead>Attempts</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {errors.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell className="whitespace-nowrap">{fmtTime(e.created_at)}</TableCell>
                    <TableCell>{botName(e.channel_id)}</TableCell>
                    <TableCell>{e.method}</TableCell>
                    <TableCell>
                      {e.error_kind}
                      {e.error_code !== null ? ` (${e.error_code})` : ""}
                      {e.retry_after_seconds !== null
                        ? `, retry after ${e.retry_after_seconds}s`
                        : ""}
                    </TableCell>
                    <TableCell>{e.attempts}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="text-muted-foreground"
          onClick={() => void load()}
        >
          Refresh errors
        </Button>
      </CardContent>
    </Card>
  );
}

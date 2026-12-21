import { CreateTokenDialog } from "@/components/CreateTokenDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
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
import { ApiError, api } from "@/lib/api";
import { fmtTime } from "@/lib/format";
import { presetLabel } from "@/lib/token-presets";
import type { ApiTokenInfo, Me, Owner } from "@/lib/types";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

function isExpired(t: ApiTokenInfo): boolean {
  return t.expires_at !== null && Date.parse(t.expires_at) <= Date.now();
}

/**
 * API tokens in Settings. Managing tokens needs a full admin token, so a
 * limited token sees one quiet note instead of a broken table.
 */
export function TokensCard({ token }: { token: string }) {
  const [tokens, setTokens] = useState<ApiTokenInfo[]>([]);
  const [owners, setOwners] = useState<Owner[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [currentOwnerId, setCurrentOwnerId] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const load = useCallback(async () => {
    if (!token) {
      setTokens([]);
      setOwners([]);
      setNote("Connect above to manage tokens.");
      return;
    }
    try {
      const [me, list] = await Promise.all([
        api<Me>(token, "/api/me"),
        api<{ tokens: ApiTokenInfo[]; owners: Owner[] }>(token, "/api/tokens"),
      ]);
      setCurrentId(me.id);
      setCurrentOwnerId(me.owner_id);
      setTokens(list.tokens);
      setOwners(list.owners ?? []);
      setNote(null);
      setError(null);
    } catch (e) {
      setTokens([]);
      setOwners([]);
      if (e instanceof ApiError && e.status === 403) {
        setNote("Managing tokens needs a full admin token.");
        setError(null);
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = (t: ApiTokenInfo) => {
    if (
      !window.confirm(
        `Revoke "${t.name}"? New requests with it fail. Download links already made keep working until they expire.`,
      )
    ) {
      return;
    }
    void (async () => {
      try {
        await api(token, `/api/tokens/${encodeURIComponent(t.id)}`, { method: "DELETE" });
        toast.success("Token revoked");
        await load();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    })();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Tokens</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          One token per client or device, under an owner. Shown once, when created.
        </p>
        {note ? <p className="text-sm text-muted-foreground">{note}</p> : null}
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {note ? null : (
          <>
            <Button onClick={() => setCreateOpen(true)}>Create token</Button>
            <div className="overflow-x-auto rounded-xl border border-border/80">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Owner</TableHead>
                    <TableHead>Access</TableHead>
                    <TableHead>Last used</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Expires</TableHead>
                    <TableHead>
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tokens.map((t) => (
                    <TableRow key={t.id}>
                      <TableCell>
                        <span className="font-medium">{t.name}</span>{" "}
                        {t.id === currentId ? <Badge variant="secondary">This token</Badge> : null}{" "}
                        {isExpired(t) ? <Badge variant="destructive">Expired</Badge> : null}
                        <span
                          className="block font-mono text-xs text-muted-foreground"
                          title={
                            t.token_suffix ? undefined : "Fills in the next time this token is used"
                          }
                        >
                          {t.token_suffix ? `…${t.token_suffix}` : "—"}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span className="block max-w-36 truncate" title={t.owner_name ?? undefined}>
                          {t.owner_name ?? "—"}
                        </span>
                      </TableCell>
                      <TableCell>{presetLabel(t.scopes)}</TableCell>
                      <TableCell>{t.last_used_at ? fmtTime(t.last_used_at) : "Never"}</TableCell>
                      <TableCell>{fmtTime(t.created_at)}</TableCell>
                      <TableCell>{t.expires_at ? fmtTime(t.expires_at) : "Never"}</TableCell>
                      <TableCell>
                        {t.id === currentId ? null : (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-muted-foreground underline"
                            onClick={() => revoke(t)}
                          >
                            Revoke
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        )}
        <CreateTokenDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          token={token}
          owners={owners}
          defaultOwnerId={currentOwnerId}
          onCreated={load}
        />
      </CardContent>
    </Card>
  );
}

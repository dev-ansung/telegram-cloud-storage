import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface TokenBarProps {
  tokenInput: string;
  onTokenInput: (value: string) => void;
  connected: boolean;
  connNote: string;
  connError: string | null;
  onConnect: () => void;
  onDisconnect: () => void;
}

export function TokenBar({
  tokenInput,
  onTokenInput,
  connected,
  connNote,
  connError,
  onConnect,
  onDisconnect,
}: TokenBarProps) {
  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-full space-y-1.5 sm:w-auto sm:min-w-0 sm:flex-1">
            <Label htmlFor="token">Admin API token</Label>
            <Input
              id="token"
              type="password"
              placeholder="tcs_…"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={tokenInput}
              onChange={(e) => onTokenInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onConnect();
              }}
            />
          </div>
          <Button onClick={onConnect}>Connect</Button>
          {connected ? (
            <Button variant="ghost" onClick={onDisconnect}>
              Disconnect
            </Button>
          ) : null}
          <span
            className={
              connected
                ? "rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-700"
                : "text-sm text-muted-foreground"
            }
          >
            {connNote}
          </span>
        </div>
        <p className="text-sm text-muted-foreground">
          Saved in this browser only. Disconnect removes it.
        </p>
        {connError ? (
          <Alert variant="destructive">
            <AlertDescription>{connError}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}

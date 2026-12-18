import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { TOKEN_PRESETS } from "@/lib/token-presets";
import { useState } from "react";
import { toast } from "sonner";

interface CreateTokenDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  token: string;
  onCreated: () => Promise<void>;
}

export function CreateTokenDialog({
  open,
  onOpenChange,
  token,
  onCreated,
}: CreateTokenDialogProps) {
  const [name, setName] = useState("");
  const [preset, setPreset] = useState<string>("files");
  const [ownValue, setOwnValue] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setName("");
    setPreset("files");
    setOwnValue("");
    setCreated(null);
    setError(null);
  };

  const submit = async () => {
    setError(null);
    if (!name.trim()) {
      setError("Give the token a name, so you know what it is for later.");
      return;
    }
    setSaving(true);
    try {
      const res = await api<{ token: string }>(token, "/api/tokens", {
        method: "POST",
        body: { name: name.trim(), preset, value: ownValue || undefined },
      });
      setCreated(res.token);
      setOwnValue("");
      await onCreated();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const copy = async () => {
    if (!created) return;
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(created);
      toast.success("Token copied");
    } else {
      window.prompt("Copy the token:", created);
    }
  };

  const hint = TOKEN_PRESETS.find((p) => p.value === preset)?.hint;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{created ? "Token created" : "Create token"}</DialogTitle>
          <DialogDescription>
            {created
              ? "Copy it now — you won't see it again. Only its hash is stored."
              : "A token for one client or device, with only the access it needs."}
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <div className="space-y-3">
            <code className="block overflow-x-auto rounded-lg bg-zinc-900 p-3 text-xs break-all text-zinc-100">
              {created}
            </code>
            <Button onClick={() => void copy()}>Copy token</Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="tokenName">Name</Label>
              <Input
                id="tokenName"
                placeholder="claude-mcp"
                autoComplete="off"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tokenPreset">Access</Label>
              <select
                id="tokenPreset"
                className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs outline-none"
                value={preset}
                onChange={(e) => setPreset(e.target.value)}
              >
                {TOKEN_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <p className="text-sm text-muted-foreground">{hint}</p>
            </div>
            <details className="rounded-lg border p-3">
              <summary className="cursor-pointer text-sm font-medium">Set your own value</summary>
              <div className="space-y-1.5 pt-3">
                <Input
                  type="password"
                  placeholder="A word or phrase you will remember"
                  autoComplete="new-password"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={ownValue}
                  onChange={(e) => setOwnValue(e.target.value)}
                />
                <p className="text-sm text-muted-foreground">
                  Leave blank for a random token. A short word is guessable, and this page is public
                  — only do this for a value you have to type by hand. No spaces or quotes.
                </p>
              </div>
            </details>
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        )}
        <DialogFooter>
          {created ? (
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          ) : (
            <>
              <Button variant="secondary" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button onClick={() => void submit()} disabled={saving}>
                Create token
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

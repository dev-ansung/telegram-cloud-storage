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
import type { Owner } from "@/lib/types";
import { useState } from "react";
import { toast } from "sonner";
import { NEW_OWNER, SELECT_CLASS, TokenOwnerField } from "./TokenOwnerField";

interface CreateTokenDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  token: string;
  owners: Owner[];
  /** The caller's own owner — labelled, never silently preselected. */
  defaultOwnerId: string | null;
  onCreated: () => Promise<void>;
}

export function CreateTokenDialog({
  open,
  onOpenChange,
  token,
  owners,
  defaultOwnerId,
  onCreated,
}: CreateTokenDialogProps) {
  const [name, setName] = useState("");
  // Null until the user picks; TokenOwnerField explains why.
  const [ownerChoice, setOwnerChoice] = useState<string | null>(null);
  const [newOwnerName, setNewOwnerName] = useState("");
  const [preset, setPreset] = useState<string>("files");
  const [ownValue, setOwnValue] = useState("");
  const [created, setCreated] = useState<{ value: string; ownerName: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const owner = ownerChoice;

  const reset = () => {
    setName("");
    setOwnerChoice(null);
    setNewOwnerName("");
    setPreset("files");
    setOwnValue("");
    setCreated(null);
    setError(null);
  };

  const submit = async () => {
    setError(null);
    if (!name.trim()) {
      setError("Give the token a name.");
      return;
    }
    if (!owner) {
      setError("Choose an owner — that choice is what this token can reach.");
      return;
    }
    if (owner === NEW_OWNER && !newOwnerName.trim()) {
      setError("Give the new owner a name.");
      return;
    }
    setSaving(true);
    try {
      const res = await api<{ token: string; owner_name: string | null }>(token, "/api/tokens", {
        method: "POST",
        body: {
          name: name.trim(),
          preset,
          value: ownValue || undefined,
          ...(owner === NEW_OWNER ? { owner_name: newOwnerName.trim() } : { owner_id: owner }),
        },
      });
      setCreated({ value: res.token, ownerName: res.owner_name });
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
      await navigator.clipboard.writeText(created.value);
      toast.success("Token copied");
    } else {
      window.prompt("Copy the token:", created.value);
    }
  };

  // The footer buttons change the parent's state directly, which never
  // reaches the Dialog's onOpenChange — reset here too, or a reopened
  // dialog would still show the last token.
  const close = () => {
    reset();
    onOpenChange(false);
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
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{created ? "Token created" : "Create token"}</DialogTitle>
          <DialogDescription>
            {created ? "Copy it now — you won't see it again." : "For one client or device."}
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <div className="space-y-3">
            {created.ownerName ? (
              <p className="text-sm text-muted-foreground">
                Owner: <span className="font-medium text-foreground">{created.ownerName}</span>
              </p>
            ) : null}
            <code className="block overflow-x-auto rounded-xl bg-[#102f45] p-4 text-xs break-all text-[#e6f3fb]">
              {created.value}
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
                className={SELECT_CLASS}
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
            <TokenOwnerField
              token={token}
              owners={owners}
              defaultOwnerId={defaultOwnerId}
              preset={preset}
              owner={owner}
              onOwnerChange={setOwnerChoice}
              newOwnerName={newOwnerName}
              onNewOwnerNameChange={setNewOwnerName}
            />
            <details className="rounded-xl border border-border/80 bg-[#f7fbfe] p-3.5">
              <summary className="cursor-pointer text-sm font-medium">Set your own value</summary>
              <div className="space-y-1.5 pt-3">
                <Input
                  type="password"
                  placeholder="No spaces or quotes"
                  autoComplete="new-password"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={ownValue}
                  onChange={(e) => setOwnValue(e.target.value)}
                />
                <p className="text-sm text-muted-foreground">
                  Leave blank for a random token. Your own value needs at least{" "}
                  {preset === "admin" ? "16" : "12"} characters and can't be a common password —
                  this API is on the public internet, so a guessable token is an open door.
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
            <Button variant="secondary" onClick={close}>
              Done
            </Button>
          ) : (
            <>
              <Button variant="secondary" onClick={close}>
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

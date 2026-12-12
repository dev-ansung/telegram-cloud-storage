import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { cleanBotToken, looksLikeInternalId } from "@/lib/tokens";
import type { Channel } from "@/lib/types";
import { useEffect, useState } from "react";
import { toast } from "sonner";

interface EditBotDialogProps {
  channel: Channel | null;
  onOpenChange: (open: boolean) => void;
  token: string;
  onSaved: () => Promise<void>;
}

/** Validate the edit form; returns an error message or null when valid. */
function validateEdit(name: string, chatId: string, priority: number): string | null {
  if (!name || !chatId) return "Name and channel chat ID are required.";
  if (!priority || priority < 1 || priority > 1000) return "Priority must be 1-1000.";
  if (looksLikeInternalId(chatId)) {
    return "That looks like an internal ID (ch_…), not a Telegram channel ID. Use the Telegram channel ID (e.g. -100…).";
  }
  return null;
}

export function EditBotDialog({ channel, onOpenChange, token, onSaved }: EditBotDialogProps) {
  const [name, setName] = useState("");
  const [chatId, setChatId] = useState("");
  const [priority, setPriority] = useState("100");
  const [enabled, setEnabled] = useState(true);
  const [newToken, setNewToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Pre-fill from the bot being edited each time the dialog opens.
  useEffect(() => {
    if (channel) {
      setName(channel.name ?? "");
      setChatId(channel.chat_id ?? "");
      setPriority(String(channel.priority || 100));
      setEnabled(Boolean(channel.enabled));
      setNewToken("");
      setError(null);
    }
  }, [channel]);

  const submit = async () => {
    if (!channel) return;
    setError(null);
    const cleanName = name.trim();
    const cleanChatId = chatId.trim();
    const pri = Number.parseInt(priority, 10);
    const cleanNewToken = cleanBotToken(newToken);
    const validationError = validateEdit(cleanName, cleanChatId, pri);
    if (validationError) {
      setError(validationError);
      return;
    }
    setSaving(true);
    try {
      await api(token, `/api/channels/${encodeURIComponent(channel.id)}`, {
        method: "PATCH",
        body: { name: cleanName, chat_id: cleanChatId, priority: pri, enabled },
      });
      if (cleanNewToken) {
        await api(token, `/api/channels/${encodeURIComponent(channel.id)}/credentials`, {
          method: "POST",
          body: { bot_token: cleanNewToken },
        });
      }
      toast.success("Bot updated");
      onOpenChange(false);
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={channel !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit bot</DialogTitle>
          <DialogDescription>
            Changing the channel ID is verified with getChat before it is saved.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="edName">Bot name</Label>
            <Input
              id="edName"
              autoComplete="off"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edChatId">Channel ID</Label>
            <Input
              id="edChatId"
              autoComplete="off"
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
            />
            <p className="text-sm text-muted-foreground">
              The ch_… value in the list is the Worker&apos;s internal ID, not the channel ID.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edPriority">Priority (1–1000)</Label>
            <Input
              id="edPriority"
              inputMode="numeric"
              autoComplete="off"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="edEnabled"
              checked={enabled}
              onCheckedChange={(v) => setEnabled(v === true)}
            />
            <Label htmlFor="edEnabled" className="font-normal">
              Enabled
            </Label>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edToken">New bot token (optional — rotates the credential)</Label>
            <Input
              id="edToken"
              type="password"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={newToken}
              onChange={(e) => setNewToken(e.target.value)}
            />
          </div>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={saving}>
            Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

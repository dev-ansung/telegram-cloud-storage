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
import { cleanBotToken, looksLikeInternalId } from "@/lib/tokens";
import { useState } from "react";
import { toast } from "sonner";

interface AddBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  token: string;
  onSaved: () => Promise<void>;
}

export function AddBotDialog({ open, onOpenChange, token, onSaved }: AddBotDialogProps) {
  const [name, setName] = useState("");
  const [chatId, setChatId] = useState("");
  const [botToken, setBotToken] = useState("");
  const [priority, setPriority] = useState("100");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setName("");
    setChatId("");
    setBotToken("");
    setPriority("100");
    setError(null);
  };

  const submit = async () => {
    setError(null);
    const cleanChatId = chatId.trim();
    const cleanTokenValue = cleanBotToken(botToken);
    if (!cleanChatId || !cleanTokenValue) {
      setError(
        "Channel chat ID and bot token are required. The name is optional — leave it blank to use the bot's name.",
      );
      return;
    }
    if (looksLikeInternalId(cleanChatId)) {
      setError(
        "That looks like an internal ID (ch_…), not a Telegram channel ID. Use the Telegram channel ID (e.g. -100…).",
      );
      return;
    }
    const pri = Number.parseInt(priority, 10);
    const finalPriority = !pri || pri < 1 || pri > 1000 ? 100 : pri;
    setSaving(true);
    try {
      await api(token, "/api/channels", {
        method: "POST",
        body: {
          name: name.trim() || undefined,
          chat_id: cleanChatId,
          bot_token: cleanTokenValue,
          priority: finalPriority,
        },
      });
      toast.success("Bot added");
      onOpenChange(false);
      reset();
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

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
          <DialogTitle>Add bot</DialogTitle>
          <DialogDescription>
            The Worker verifies the token with getMe and proves channel access with getChat before
            adding the bot. Bot tokens are never displayed after entry.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="chName">Bot name</Label>
            <Input
              id="chName"
              placeholder="an_muse2_bot"
              autoComplete="off"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <p className="text-sm text-muted-foreground">Leave blank to use the bot&apos;s name.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="chChatId">Channel ID</Label>
            <Input
              id="chChatId"
              placeholder="-1001234567890"
              autoComplete="off"
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
            />
            <p className="text-sm text-muted-foreground">
              The Telegram channel ID — a number like -100…. The ch_… value in the list is this
              Worker&apos;s internal ID, not the channel ID: do not paste it here.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="chBotToken">Bot token</Label>
            <Input
              id="chBotToken"
              type="password"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="chPriority">Priority (1–1000, default 100)</Label>
            <Input
              id="chPriority"
              inputMode="numeric"
              autoComplete="off"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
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
            Add bot
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

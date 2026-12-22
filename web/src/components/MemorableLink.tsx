import type { ShareLink } from "@/components/ShareDialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useId, useState } from "react";
import { toast } from "sonner";

export interface MemorableShareLink extends ShareLink {
  alias: string;
  custom?: boolean;
}

/** How one dialog mints and revokes its short link (§12.5). Custom
 *  names are downloads only; the guest dialog simply never offers one,
 *  and the server refuses one regardless. */
export interface MemorableLinkSource {
  mint: (custom?: string) => Promise<MemorableShareLink>;
  revoke: (alias: string) => Promise<void>;
  allowCustom?: boolean;
}

interface MemorableLinkProps {
  source: MemorableLinkSource;
  /** The short link minted in this dialog, if any. */
  current: MemorableShareLink | null;
  showing: boolean;
  onMinted: (link: MemorableShareLink) => void;
  onShowing: (showing: boolean) => void;
  onRevoked: () => void;
}

/**
 * The quiet row under Copy: a short, typeable link is an option, never
 * the default, and it is minted only when asked for — opening the
 * dialog creates no names. A chosen name is a form of its own, behind
 * a plain public opt-in, because guessable is a different promise.
 */
export function MemorableLink({
  source,
  current,
  showing,
  onMinted,
  onShowing,
  onRevoked,
}: MemorableLinkProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [name, setName] = useState("");
  const [isPublic, setIsPublic] = useState(false);
  const nameId = useId();
  const publicId = useId();

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const mint = (custom?: string) =>
    run(async () => {
      const link = await source.mint(custom);
      // One short link at a time from this dialog: a chosen name
      // replaces the generated one rather than leaving both live.
      if (current && current.alias !== link.alias) {
        await source.revoke(current.alias).catch(() => {});
      }
      setChoosing(false);
      setName("");
      setIsPublic(false);
      onMinted(link);
    });

  const revoke = () =>
    run(async () => {
      if (!current) return;
      await source.revoke(current.alias);
      onRevoked();
      toast.success(
        current.custom
          ? "Name revoked. Cached copies may serve for up to a day."
          : "Short link revoked. The signed link still works until it expires.",
      );
    });

  if (choosing) {
    return (
      <div className="space-y-3 rounded-xl border border-border/70 p-3">
        <div className="space-y-1.5">
          <Label htmlFor={nameId}>Name</Label>
          <Input
            id={nameId}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="vacation-2026"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <p className="text-xs text-muted-foreground">
            Lowercase letters, digits, and hyphens. A name is never reused, even after you revoke
            it.
          </p>
        </div>
        <div className="flex items-start gap-2">
          <Checkbox
            id={publicId}
            checked={isPublic}
            onCheckedChange={(v) => setIsPublic(v === true)}
          />
          <Label htmlFor={publicId} className="font-normal">
            Publish this file — anyone who knows the name can download it, with no expiry, until you
            revoke the name or delete the file. Cached copies may serve for up to a day after that.
          </Label>
        </div>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <div className="flex gap-2">
          <Button
            className="flex-1"
            disabled={busy || !isPublic || name.trim().length < 3}
            onClick={() => void mint(name.trim().toLowerCase())}
          >
            Publish
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setChoosing(false)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-center">
        {!current ? (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void mint()}>
            {busy ? "Making a short link…" : "Make a short link you can type"}
          </Button>
        ) : (
          <>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => onShowing(!showing)}>
              {showing ? "Show the signed link" : "Show the short link"}
            </Button>
            {showing && source.allowCustom ? (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setChoosing(true)}>
                Choose your own name
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy}
              onClick={() => void revoke()}
            >
              {current.custom ? "Revoke name" : "Revoke short link"}
            </Button>
          </>
        )}
      </div>
      {error ? <p className="text-center text-sm text-destructive">{error}</p> : null}
    </div>
  );
}

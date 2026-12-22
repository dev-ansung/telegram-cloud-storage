import {
  MemorableLink,
  type MemorableLinkSource,
  type MemorableShareLink,
} from "@/components/MemorableLink";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { qrMatrix, qrPath } from "@/lib/qr";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

export interface ShareLink {
  url: string;
  /** Null for a published name: it does not expire. */
  expiresAt: string | null;
  /** One plain line about what the link does, e.g. its size allowance. */
  note?: string;
}

interface ShareActionProps {
  /** Trigger label, in the user's words: "Share", "Request a file". */
  label: string;
  title: string;
  description: string;
  /** Mint a fresh link. Called on every open, so the dialog never
   *  shows a link that expired while the page sat there. */
  mint: () => Promise<ShareLink>;
  /** Optional short, typeable link (§12.5), minted only on request. */
  memorable?: MemorableLinkSource;
  size?: "sm" | "default";
  disabled?: boolean;
}

/** "6:29 PM" today, a date once it is not — links live minutes. */
function fmtExpiry(iso: string): string {
  const at = new Date(iso);
  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : at.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}

/**
 * The one sharing dialog, for sending a file and for requesting one:
 * the link is the feature, QR and native share are ways to move it.
 * Copy is the primary action; the QR is for the phone in front of you.
 */
export function ShareAction({
  label,
  title,
  description,
  mint,
  memorable,
  size = "sm",
  disabled,
}: ShareActionProps) {
  const [open, setOpen] = useState(false);
  const [signed, setSigned] = useState<ShareLink | null>(null);
  const [short, setShort] = useState<MemorableShareLink | null>(null);
  const [showShort, setShowShort] = useState(false);
  const link = showShort && short ? short : signed;
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const urlInput = useRef<HTMLInputElement>(null);

  const show = async () => {
    setOpen(true);
    setSigned(null);
    setShort(null);
    setShowShort(false);
    setError(null);
    setCopied(false);
    try {
      setSigned(await mint());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const copy = async () => {
    if (!link) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(link.url);
    } catch {
      // Clipboard refused (permissions, insecure context): select the
      // link so one keystroke or long-press finishes the job.
      urlInput.current?.focus();
      urlInput.current?.select();
      toast("Link selected — copy it from the field.");
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const nativeShare = async () => {
    if (!link) return;
    try {
      await navigator.share({ title, url: link.url });
    } catch {
      // Dismissed or unsupported mid-flight: the link is still here.
    }
  };

  const matrix = useMemo(() => (link ? qrMatrix(link.url) : null), [link]);
  const canNativeShare = typeof navigator !== "undefined" && "share" in navigator;

  return (
    <>
      <Button size={size} variant="secondary" onClick={() => void show()} disabled={disabled}>
        {label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : !link || !matrix ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Making a link…</p>
          ) : (
            <div className="space-y-4">
              <svg
                viewBox={`0 0 ${matrix.length} ${matrix.length}`}
                className="mx-auto size-56 rounded-xl border border-border/70 bg-white"
                role="img"
                aria-label={`QR code for this ${title.toLowerCase()} link`}
                shapeRendering="crispEdges"
              >
                <rect width={matrix.length} height={matrix.length} fill="#ffffff" />
                <path d={qrPath(matrix)} fill="#0c1d33" />
              </svg>
              <div className="space-y-1.5">
                {showShort && short ? (
                  // A typeable link must be readable whole: a one-line
                  // input cuts the suffix off on a phone, which is the
                  // part that matters. Copy still copies the full URL.
                  <p
                    aria-label="Share link"
                    className="rounded-xl border border-input bg-[#f7fbfe] px-3.5 py-2.5 text-center text-sm [overflow-wrap:anywhere] select-all"
                  >
                    <span className="text-muted-foreground">
                      {short.url.slice(0, short.url.length - short.alias.length)}
                    </span>
                    <span className="font-semibold">{short.alias}</span>
                  </p>
                ) : (
                  <Input
                    ref={urlInput}
                    readOnly
                    value={link.url}
                    aria-label="Share link"
                    onFocus={(e) => e.target.select()}
                    className="text-xs"
                  />
                )}
                <p className="text-center text-sm text-muted-foreground">
                  {link.note ? `${link.note} ` : ""}
                  {link.expiresAt
                    ? `Expires ${fmtExpiry(link.expiresAt)}.`
                    : "Published — no expiry. Revoke the name to take it down."}
                </p>
              </div>
              <div className="flex gap-2">
                <Button className="flex-1" onClick={() => void copy()}>
                  {copied ? "Copied" : "Copy link"}
                </Button>
                {canNativeShare ? (
                  <Button variant="secondary" onClick={() => void nativeShare()}>
                    Share…
                  </Button>
                ) : null}
              </div>
              {memorable ? (
                <MemorableLink
                  source={memorable}
                  current={short}
                  showing={showShort}
                  onMinted={(minted) => {
                    setShort(minted);
                    setShowShort(true);
                    setCopied(false);
                  }}
                  onShowing={(showing) => {
                    setShowShort(showing);
                    setCopied(false);
                  }}
                  onRevoked={() => {
                    setShort(null);
                    setShowShort(false);
                  }}
                />
              ) : null}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

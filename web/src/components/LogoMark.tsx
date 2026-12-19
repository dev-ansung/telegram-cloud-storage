import { cn } from "@/lib/utils";

/**
 * The mark: one of the bots, chunk tiles for a mouth — the same bot and
 * chunk motif as the README banner. Generic geometry only: no Telegram,
 * Cloudflare, or GitHub logo, and no paper plane to confuse it with one.
 * Flat shapes on a 48 grid, so it stays clean down to 32px.
 */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 48 48"
      aria-hidden="true"
      className={cn("size-10 shrink-0 drop-shadow-[0_8px_16px_rgb(20_120_173/0.35)]", className)}
    >
      <rect width="48" height="48" rx="14" fill="#229ed9" />
      <circle cx="24" cy="10" r="2.8" fill="#ffffff" />
      <rect x="22.9" y="12" width="2.2" height="5.5" rx="1.1" fill="#ffffff" />
      <rect x="6.5" y="24.5" width="3.5" height="8" rx="1.75" fill="#ffffff" opacity="0.8" />
      <rect x="38" y="24.5" width="3.5" height="8" rx="1.75" fill="#ffffff" opacity="0.8" />
      <rect x="10" y="17.5" width="28" height="22" rx="11" fill="#ffffff" />
      <circle cx="18.5" cy="26" r="2.6" fill="#0c4a6e" />
      <circle cx="29.5" cy="26" r="2.6" fill="#0c4a6e" />
      <rect x="15.5" y="32" width="8" height="4" rx="2" fill="#229ed9" />
      <rect x="25.5" y="32" width="7" height="4" rx="2" fill="#a8d9f3" />
    </svg>
  );
}

/**
 * Chunk tiles in bot lanes, one still dashed (not placed yet) — a quiet
 * motif for the drop zone, where a file is about to become chunks.
 * Decoration only.
 */
export function ChunkTiles({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 96 40" aria-hidden="true" className={cn("h-auto w-32", className)}>
      <rect x="4" y="2" width="34" height="9" rx="4.5" fill="#229ed9" />
      <rect x="44" y="2" width="16" height="9" rx="4.5" fill="#9fd4ef" />
      <rect x="66" y="2" width="10" height="9" rx="4.5" fill="#cdeaf8" />
      <rect x="14" y="15.5" width="16" height="9" rx="4.5" fill="#9fd4ef" />
      <rect x="36" y="15.5" width="42" height="9" rx="4.5" fill="#1478ad" />
      <rect x="4" y="29" width="24" height="9" rx="4.5" fill="#5cb8e4" />
      <rect
        x="34.75"
        y="29.75"
        width="28.5"
        height="7.5"
        rx="3.75"
        fill="none"
        stroke="#229ed9"
        strokeWidth="1.8"
        strokeDasharray="4 3.4"
      />
      <rect x="70" y="29" width="12" height="9" rx="4.5" fill="#cdeaf8" />
    </svg>
  );
}

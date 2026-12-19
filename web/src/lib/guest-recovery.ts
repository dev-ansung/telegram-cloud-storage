// Guest recovery after the link is gone (TECHNICAL.md §12.4, §12.5).
//
// An invitation expires in 15 minutes and a short link stops
// resolving with it, but a redeemed session lives on its own TTL.
// The fragment and sessionStorage only survive a reload of the same
// tab, so closing the tab used to strand a live upload: the name
// 404s and nothing on the device still held the invitation.
//
// The fix is local state, written only after the server has redeemed
// the invitation. At that point the capability alone admits nobody —
// redemption is bound to this browser's guest secret (guest-secret.ts)
// and the file fingerprint — so keeping it beside that secret grants
// no new power, and an unredeemed invitation is never stored durably.
// Reopening /request in this browser then resumes the same session:
// no new redemption, no extended expiry, and a different browser
// still gets nothing. Entries die with the session and are cleared
// on completion.

import type { SecretStorage } from "./guest-secret";

const KEY = "tcs-guest-recovery";
/** A guest with more live sessions than this in one browser is not a
 *  guest any more; the newest win. */
const MAX_ENTRIES = 10;

export interface GuestRecovery {
  invitation: string;
  invitationId: string;
  /** Display only: which file to pick again. */
  filename: string;
  /** Session expiry, epoch ms. Past it there is nothing to resume. */
  keepUntil: number;
}

function parse(raw: string | null): GuestRecovery[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter(
      (e): e is GuestRecovery =>
        typeof e === "object" &&
        e !== null &&
        typeof (e as GuestRecovery).invitation === "string" &&
        typeof (e as GuestRecovery).invitationId === "string" &&
        typeof (e as GuestRecovery).filename === "string" &&
        typeof (e as GuestRecovery).keepUntil === "number",
    );
  } catch {
    return [];
  }
}

function write(storage: SecretStorage, entries: GuestRecovery[]): void {
  try {
    if (entries.length === 0) storage.removeItem(KEY);
    else storage.setItem(KEY, JSON.stringify(entries));
  } catch {
    // Best effort: the upload in hand still works, and a same-tab
    // reload still recovers through sessionStorage.
  }
}

/** Live recovery entries, newest first; expired ones are pruned. */
export function listGuestRecovery(storage: SecretStorage, now = Date.now()): GuestRecovery[] {
  let entries: GuestRecovery[];
  try {
    entries = parse(storage.getItem(KEY));
  } catch {
    return [];
  }
  const live = entries.filter((e) => e.keepUntil > now);
  if (live.length !== entries.length) write(storage, live);
  return live;
}

/** Remember one redeemed upload, replacing any older entry for it. */
export function saveGuestRecovery(
  storage: SecretStorage,
  entry: GuestRecovery,
  now = Date.now(),
): void {
  if (!Number.isFinite(entry.keepUntil) || entry.keepUntil <= now) return;
  const rest = listGuestRecovery(storage, now).filter((e) => e.invitationId !== entry.invitationId);
  write(storage, [entry, ...rest].slice(0, MAX_ENTRIES));
}

/** Forget one upload: delivered, or closed for good. */
export function clearGuestRecovery(
  storage: SecretStorage,
  invitationId: string,
  now = Date.now(),
): void {
  write(
    storage,
    listGuestRecovery(storage, now).filter((e) => e.invitationId !== invitationId),
  );
}

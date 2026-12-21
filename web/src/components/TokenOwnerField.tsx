import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import type { Owner } from "@/lib/types";
import { useEffect, useState } from "react";

/** Select value for "New owner" — never a real owner id. */
export const NEW_OWNER = "__new_owner__";

export const SELECT_CLASS =
  "flex h-10 w-full rounded-xl border border-input bg-card px-3.5 py-1 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25";

interface TokenOwnerFieldProps {
  token: string;
  owners: Owner[];
  /** The caller's own owner — labelled, never silently preselected. */
  defaultOwnerId: string | null;
  preset: string;
  owner: string | null;
  onOwnerChange: (owner: string | null) => void;
  newOwnerName: string;
  onNewOwnerNameChange: (name: string) => void;
}

/**
 * The owner decision, explicit. Nothing is preselected: a token under
 * an existing owner reaches that owner's files, so this is the choice
 * that decides what the token can touch. (The maintainer himself once
 * handed an app a fresh token under Default, personal files included
 * — this field is where that stops.) Selecting an existing owner
 * names the reach, with the real active file count when it loads.
 */
export function TokenOwnerField({
  token,
  owners,
  defaultOwnerId,
  preset,
  owner,
  onOwnerChange,
  newOwnerName,
  onNewOwnerNameChange,
}: TokenOwnerFieldProps) {
  // Active file count per existing owner, fetched on first selection.
  // Null = the count could not be read; the warning stays unnumbered.
  const [fileCounts, setFileCounts] = useState<Record<string, number | null>>({});
  const existingOwner = owners.find((o) => o.id === owner) ?? null;

  useEffect(() => {
    if (!existingOwner || existingOwner.id in fileCounts) return;
    const id = existingOwner.id;
    void api<{ total: number }>(
      token,
      `/api/admin/files?page=1&page_size=1&owner_id=${encodeURIComponent(id)}`,
    )
      .then((res) => setFileCounts((c) => ({ ...c, [id]: res.total })))
      .catch(() => setFileCounts((c) => ({ ...c, [id]: null })));
  }, [existingOwner, fileCounts, token]);

  const verbs = preset === "files" ? "list, download, and delete" : "list and download";
  const count = existingOwner ? fileCounts[existingOwner.id] : undefined;
  const reach =
    count === undefined || count === null
      ? `all files owned by ${existingOwner?.name}`
      : count === 0
        ? `everything later stored under ${existingOwner?.name} (no files yet)`
        : `all ${count} file${count === 1 ? "" : "s"} owned by ${existingOwner?.name}`;

  return (
    <div className="space-y-1.5">
      <Label htmlFor="tokenOwner">Owner — whose files this token reaches</Label>
      <select
        id="tokenOwner"
        className={SELECT_CLASS}
        value={owner ?? ""}
        onChange={(e) => onOwnerChange(e.target.value || null)}
      >
        <option value="" disabled>
          Choose an owner…
        </option>
        <option value={NEW_OWNER}>New owner — starts with no files</option>
        {owners.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
            {o.id === defaultOwnerId ? " (your owner)" : ""}
          </option>
        ))}
      </select>
      {owner === NEW_OWNER ? (
        <div className="space-y-1.5 pt-1.5">
          <Label htmlFor="newOwnerName">New owner name</Label>
          <Input
            id="newOwnerName"
            placeholder="my-app"
            autoComplete="off"
            value={newOwnerName}
            onChange={(e) => onNewOwnerNameChange(e.target.value)}
          />
          <p className="text-sm text-muted-foreground">
            {preset === "admin"
              ? "Uploads belong to the new owner, but an admin token still reaches every owner's files."
              : "Isolated: this token only reaches what this owner stores."}
          </p>
        </div>
      ) : existingOwner ? (
        <Alert className="border-amber-200 bg-amber-50">
          <AlertDescription className="text-amber-900">
            {preset === "admin"
              ? `An admin token reaches every owner's files, whichever owner it belongs to. Its uploads will belong to ${existingOwner.name}.`
              : `This token can ${verbs} ${reach}. A new token is not a separate space — for an app or another person, choose New owner.`}
          </AlertDescription>
        </Alert>
      ) : (
        <p className="text-sm text-muted-foreground">Tokens don't create isolation; owners do.</p>
      )}
    </div>
  );
}

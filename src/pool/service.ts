// Destination CRUD, health, enable/disable (TECHNICAL.md §4.4).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export async function listChannels(_db: D1Database): Promise<unknown[]> {
  throw new Error("not implemented: channel listing (TECHNICAL.md §4)");
}

export async function disableChannel(_db: D1Database, _channelId: string): Promise<void> {
  throw new Error("not implemented: channel disable (TECHNICAL.md §4.4)");
}

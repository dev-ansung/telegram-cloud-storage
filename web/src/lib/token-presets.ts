// Token presets, mirroring src/http/token-routes.ts. The server resolves a
// preset name to scopes; these copies exist only to label a token's scope
// set in the dashboard and to describe each preset in the create dialog.

const UPLOADS = ["uploads:create", "uploads:read", "uploads:complete", "uploads:cancel"];

export const TOKEN_PRESETS = [
  {
    value: "files",
    label: "Files",
    hint: "Upload, download, and delete files. For MCP and other clients.",
    scopes: [...UPLOADS, "files:read", "files:download", "files:delete"],
  },
  {
    value: "upload_download",
    label: "Upload & download",
    hint: "Move files, but never delete them.",
    scopes: [...UPLOADS, "files:read", "files:download"],
  },
  {
    value: "read_only",
    label: "Read only",
    hint: "List and download files.",
    scopes: ["files:read", "files:download"],
  },
  {
    value: "admin",
    label: "Admin",
    hint: "Everything, including bots, telemetry, and tokens.",
    scopes: [
      ...UPLOADS,
      "files:read",
      "files:download",
      "files:delete",
      "channels:read",
      "channels:write",
      "channels:delete",
      "credentials:write",
      "stats:read",
    ],
  },
] as const;

/**
 * True when a token holds every admin scope — the full-scope ("root")
 * token the dashboard requires. Anything less, however close (a custom
 * token with stats:read, say), cannot drive every dashboard tab, so it
 * belongs on the files page instead.
 */
export function isAdminScopes(scopes: string[]): boolean {
  const admin = TOKEN_PRESETS.find((preset) => preset.value === "admin");
  return admin?.scopes.every((scope) => scopes.includes(scope)) ?? false;
}

export function presetLabel(scopes: string[]): string {
  const match = TOKEN_PRESETS.find(
    (preset) =>
      preset.scopes.length === scopes.length &&
      preset.scopes.every((scope) => scopes.includes(scope)),
  );
  return match?.label ?? "Custom";
}

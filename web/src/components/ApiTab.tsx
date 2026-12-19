import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const ROWS: Array<[string, string, string]> = [
  ["GET", "/healthz", "Health check, no auth"],
  ["GET", "/", "Files page (HTML, no auth)"],
  ["GET", "/dashboard", "This dashboard (HTML, no auth); /admin redirects here"],
  ["GET", "/api/me", "The calling token's name, owner, and scopes (any valid token)"],
  ["GET", "/api/tokens", "List API tokens and owners, never hashes (full admin only)"],
  [
    "POST",
    "/api/tokens",
    "Create a token for an owner, from a preset or scopes; plaintext once (full admin only)",
  ],
  ["DELETE", "/api/tokens/:id", "Revoke a token (full admin only)"],
  ["POST", "/api/uploads", "Create an upload; response carries part_assignments (uploads:create)"],
  [
    "GET",
    "/api/uploads/:id",
    "Upload status, accepted/missing parts, part_assignments (uploads:read)",
  ],
  ["POST", "/api/uploads/:id/complete", "Complete an upload (uploads:complete)"],
  ["DELETE", "/api/uploads/:id", "Cancel an upload (uploads:cancel)"],
  ["PUT", "/transfer/uploads/:uploadId/:part?token=<redacted>", "Upload one part (signed link)"],
  ["GET", "/api/files", "Cursor-paginated list of the token owner's files (files:read)"],
  ["GET", "/api/files/:id", "File metadata (files:read)"],
  [
    "GET, HEAD",
    "/api/files/:id/content",
    "Authenticated file content, Range supported (files:download)",
  ],
  ["POST", "/api/files/:id/download-url", "Short-lived signed download URL (files:download)"],
  ["POST", "/api/upload-invitations", "One-file guest upload link (uploads:create + complete)"],
  [
    "POST",
    "/api/files/:id/share-alias",
    "Short typeable download link; {alias, public:true} for a chosen public name (files:download)",
  ],
  ["POST", "/api/upload-invitations/alias", "Short typeable guest link, generated only"],
  ["POST", "/api/aliases/revoke", "Revoke a short link by {alias}"],
  [
    "GET",
    "/s/:alias, /u/:alias",
    "Resolve a short link into its signed path; generic 404 otherwise",
  ],
  [
    "GET, HEAD",
    "/transfer/downloads/:fileId?token=<redacted>",
    "Signed content; playable types inline, ?download=1 forces download",
  ],
  ["DELETE", "/api/files/:id", "Delete; cleanup runs in the background (files:delete)"],
  [
    "GET",
    "/api/admin/files",
    "Paginated file list across all owners; owner_id filter, or system (full admin only)",
  ],
  [
    "GET",
    "/api/files/:id/metadata",
    "Owner, chunk map, manifest hash, bots, uploader (full admin only)",
  ],
  ["GET", "/api/cleanup-jobs/:id", "Cleanup job status (files:read)"],
  ["GET", "/api/stats", "Storage and pool statistics (stats:read)"],
  ["GET", "/api/telemetry/events?day=YYYY-MM-DD", "Telemetry events for one day (full admin only)"],
  [
    "GET",
    "/api/telemetry/summary?day=YYYY-MM-DD",
    "Telemetry summary for one day (full admin only)",
  ],
  ["GET", "/api/telemetry/archives", "Telemetry archive index (full admin only)"],
  ["GET", "/api/telemetry/archives/:day/download", "Telemetry archive log (full admin only)"],
  ["GET", "/api/channels", "List bots (channels:read)"],
  ["POST", "/api/channels", "Add a bot + credential (channels:write)"],
  ["GET", "/api/channels/:id", "One bot (channels:read)"],
  ["GET", "/api/channels/:id/health", "Bot health, checked now (channels:read)"],
  ["PATCH", "/api/channels/:id", "Update name, chat ID, priority / enabled (channels:write)"],
  ["DELETE", "/api/channels/:id", "Disable a bot (channels:delete)"],
  ["POST", "/api/channels/:id/credentials", "Rotate a bot credential (credentials:write)"],
  [
    "POST",
    "/api/channels/:id/credentials/:credentialId/retire",
    "Retire a credential version (credentials:write)",
  ],
  ["POST", "/mcp", "MCP Streamable HTTP; tools filtered by scope, files by owner"],
];

export function ApiTab() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>API</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          <code className="rounded-md bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">
            {"Authorization: Bearer <token>"}
          </code>{" "}
          for /api; signed links for /transfer. REST errors:{" "}
          <code className="rounded-md bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">
            {"{error: {code, message, request_id}}"}
          </code>
          . MCP errors are JSON-RPC. A token only sees its owner&apos;s files; the full-admin
          dashboard endpoints see every owner, plus system files.
        </p>
        <div className="overflow-x-auto rounded-xl border border-border/80">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Method</TableHead>
                <TableHead>Endpoint</TableHead>
                <TableHead>Purpose</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {ROWS.map(([method, endpoint, purpose]) => (
                <TableRow key={`${method} ${endpoint}`}>
                  <TableCell className="font-mono text-xs whitespace-nowrap">{method}</TableCell>
                  <TableCell className="font-mono text-xs break-all">{endpoint}</TableCell>
                  <TableCell>{purpose}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}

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
  ["GET", "/", "Simple upload/download page (HTML, no auth)"],
  ["GET", "/dashboard", "This dashboard (HTML, no auth); /admin redirects here"],
  ["GET", "/api/me", "The calling token's name and scopes (any valid token)"],
  ["GET", "/api/tokens", "List API tokens, never hashes (full admin only)"],
  [
    "POST",
    "/api/tokens",
    "Create a token from a preset or scopes; plaintext once (full admin only)",
  ],
  ["DELETE", "/api/tokens/:id", "Revoke a token (full admin only)"],
  [
    "POST",
    "/api/uploads",
    "Create a striped upload session; response carries part_assignments (uploads:create)",
  ],
  [
    "GET",
    "/api/uploads/:id",
    "Upload status, accepted/missing parts, part_assignments (uploads:read)",
  ],
  ["POST", "/api/uploads/:id/complete", "Complete an upload (uploads:complete)"],
  ["DELETE", "/api/uploads/:id", "Cancel an upload (uploads:cancel)"],
  [
    "PUT",
    "/transfer/uploads/:uploadId/:part?token=<redacted>",
    "Upload one 16 MiB part (signed capability)",
  ],
  ["GET", "/api/files", "Cursor-paginated file list (files:read)"],
  ["GET", "/api/files/:id", "File metadata (files:read)"],
  [
    "GET, HEAD",
    "/api/files/:id/content",
    "Authenticated file content, Range supported (files:read)",
  ],
  ["POST", "/api/files/:id/download-url", "Short-lived signed download URL (files:download)"],
  [
    "GET, HEAD",
    "/transfer/downloads/:fileId?token=<redacted>",
    "Signed content access (capability). Playable types (video, audio, image, PDF, text) are served inline so a signed link plays in the browser; ?download=1 forces a download instead.",
  ],
  ["DELETE", "/api/files/:id", "Logical delete, creates a cleanup job (files:delete)"],
  ["GET", "/api/admin/files", "Paginated admin file list (full admin only)"],
  ["GET", "/api/files/:id/metadata", "Chunk map, manifest hash, bots, uploader (full admin only)"],
  ["GET", "/api/cleanup-jobs/:id", "Cleanup job status (files:read)"],
  ["GET", "/api/stats", "Storage and pool statistics (stats:read)"],
  ["GET", "/api/telemetry/events?day=YYYY-MM-DD", "Telemetry events for one day (stats:read)"],
  ["GET", "/api/telemetry/summary?day=YYYY-MM-DD", "Telemetry summary for one day (stats:read)"],
  ["GET", "/api/telemetry/archives", "Telemetry archive index (stats:read)"],
  ["GET", "/api/telemetry/archives/:day/download", "Decrypted telemetry archive log (stats:read)"],
  ["GET", "/api/channels", "List bots (channels:read)"],
  ["POST", "/api/channels", "Add a bot + credential (channels:write)"],
  ["GET", "/api/channels/:id", "One bot (channels:read)"],
  ["GET", "/api/channels/:id/health", "Per-bot health: getMe + getChat right now (channels:read)"],
  ["PATCH", "/api/channels/:id", "Update name, chat ID, priority / enabled (channels:write)"],
  ["DELETE", "/api/channels/:id", "Disable a bot (channels:delete)"],
  ["POST", "/api/channels/:id/credentials", "Rotate a bot credential (credentials:write)"],
  [
    "POST",
    "/api/channels/:id/credentials/:credentialId/retire",
    "Retire a credential version (credentials:write)",
  ],
  [
    "POST",
    "/mcp",
    "MCP Streamable HTTP, stateless JSON; scoped bearer token, tools filtered by scope",
  ],
];

export function ApiTab() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>API contract</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Management endpoints need a scoped bearer token (
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            {"Authorization: Bearer <token>"}
          </code>
          ). Transfer endpoints use a short-lived signed capability in the URL. Errors use the{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            {"{error: {code, message, request_id}}"}
          </code>{" "}
          envelope.
        </p>
        <div className="overflow-x-auto rounded-md border">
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

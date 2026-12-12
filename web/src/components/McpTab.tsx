import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export function McpTab() {
  const origin = window.location.origin;
  return (
    <Card>
      <CardHeader>
        <CardTitle>MCP</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p>
          <Badge variant="secondary">Phase 3 — not live yet</Badge>
        </p>
        <p className="text-muted-foreground">
          The MCP endpoint currently returns 501. When Phase 3 lands, it will be Streamable HTTP at{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">{origin}/mcp</code> with a scoped
          bearer token. MCP tools never carry file bytes — clients move bytes through signed
          transfer URLs.
        </p>
        <p>
          <strong>File and transfer tools (10):</strong> create_upload, get_upload_status,
          complete_upload, cancel_upload, list_files, get_file_info, get_download_url, delete_file,
          get_cleanup_status, get_storage_stats.
        </p>
        <p>
          <strong>Pool administration tools (6):</strong> list_channels, create_channel,
          update_channel, rotate_channel_credential, retire_channel_credential, disable_channel.
        </p>
        <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-3 text-xs text-zinc-100">
          {`claude mcp add --transport http telegram-storage ${origin}/mcp --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"`}
        </pre>
      </CardContent>
    </Card>
  );
}

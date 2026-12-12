import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export function McpTab() {
  const origin = window.location.origin;
  return (
    <Card>
      <CardHeader>
        <CardTitle>MCP</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p>
          <Badge>Live</Badge>
        </p>
        <p className="text-muted-foreground">
          Streamable HTTP at{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">{origin}/mcp</code>. Connect with a
          scoped API token as a bearer token. Tools are filtered by the token&apos;s scopes, so give
          an agent only the scopes it needs — pool and credential tools need admin scopes.
        </p>

        <div className="space-y-2">
          <p className="font-medium">Connect</p>
          <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-3 text-xs text-zinc-100">
            {`claude mcp add --transport http telegram-storage ${origin}/mcp --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"`}
          </pre>
          <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-3 text-xs text-zinc-100">
            {`export TELEGRAM_STORAGE_TOKEN=YOUR_SCOPED_API_TOKEN
codex mcp add telegram-storage --url ${origin}/mcp --bearer-token-env-var TELEGRAM_STORAGE_TOKEN`}
          </pre>
        </div>

        <div className="space-y-2">
          <p className="font-medium">How files move</p>
          <p className="text-muted-foreground">
            MCP tools never carry file bytes. <code>create_upload</code> returns a signed part URL
            template; the client PUTs each part over HTTP — one part in flight per bot, parallel
            only across bots — then calls <code>complete_upload</code>.{" "}
            <code>get_download_url</code> returns a signed HTTP download URL. Signed URLs are bearer
            credentials until they expire.
          </p>
        </div>

        <p>
          <strong>File and transfer tools (10):</strong> create_upload, get_upload_status,
          complete_upload, cancel_upload, list_files, get_file_info, get_download_url, delete_file,
          get_cleanup_status, get_storage_stats.
        </p>
        <p>
          <strong>Pool administration tools (6):</strong> list_channels, create_channel,
          update_channel, rotate_channel_credential, retire_channel_credential, disable_channel.
        </p>
      </CardContent>
    </Card>
  );
}

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export function McpTab() {
  const origin = window.location.origin;
  return (
    <Card>
      <CardHeader>
        <CardTitle>MCP</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-muted-foreground">
          Streamable HTTP at{" "}
          <code className="rounded-md bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">
            {origin}/mcp
          </code>
          . Create a Files token in Settings → Tokens — it only sees its owner&apos;s files, tools
          follow its scopes, and Files has no stats:read, so <code>get_storage_stats</code>{" "}
          won&apos;t appear.
        </p>

        <div className="space-y-2">
          <p className="font-medium">Connect</p>
          <pre className="overflow-x-auto rounded-xl bg-[#102f45] p-4 text-xs leading-relaxed text-[#e6f3fb]">
            {`claude mcp add --transport http telegram-storage ${origin}/mcp --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"`}
          </pre>
          <pre className="overflow-x-auto rounded-xl bg-[#102f45] p-4 text-xs leading-relaxed text-[#e6f3fb]">
            {`export TELEGRAM_STORAGE_TOKEN=YOUR_SCOPED_API_TOKEN
codex mcp add telegram-storage --url ${origin}/mcp --bearer-token-env-var TELEGRAM_STORAGE_TOKEN`}
          </pre>
        </div>

        <p className="text-muted-foreground">
          File bytes move over signed HTTP URLs, not MCP. A signed URL works for anyone until it
          expires.
        </p>

        <p>
          <strong>File and transfer tools (10):</strong> create_upload, get_upload_status,
          complete_upload, cancel_upload, list_files, get_file_info, get_download_url, delete_file,
          get_cleanup_status, get_storage_stats.
        </p>
        <p>
          <strong>Bot tools (6, admin scopes):</strong> list_channels, create_channel,
          update_channel, rotate_channel_credential, retire_channel_credential, disable_channel.
        </p>
      </CardContent>
    </Card>
  );
}

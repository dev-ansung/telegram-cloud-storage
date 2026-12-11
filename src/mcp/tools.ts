// Tool-to-service bindings (TECHNICAL.md §15.1, §15.2).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

// Tool inventory from TECHNICAL.md §15.1. Names only — no handlers yet.
export const MCP_TOOL_NAMES = [
  "create_upload",
  "get_upload_status",
  "complete_upload",
  "cancel_upload",
  "list_files",
  "get_file_info",
  "get_download_url",
  "delete_file",
  "get_cleanup_status",
  "get_storage_stats",
  "list_channels",
  "create_channel",
  "update_channel",
  "rotate_channel_credential",
  "retire_channel_credential",
  "disable_channel",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

// File and transfer MCP tools (TECHNICAL.md §15.1). Handlers call the
// same services as REST; bytes never move through MCP — create_upload
// and get_download_url return short-lived signed transfer URLs for the
// exact requested resource, and the client moves bytes over HTTP.

import type { McpServer } from "@modelcontextprotocol/server";
import { getCleanupJobStatus } from "../storage/cleanup-service";
import { createDownloadUrl } from "../storage/download-service";
import { deleteFile, getFileInfo, getStorageStats, listFiles } from "../storage/file-service";
import { preflightUpload } from "../storage/preflight";
import {
  type UploadSessionInfo,
  cancelUpload,
  completeUpload,
  createUpload,
  getUploadStatus,
} from "../storage/upload-service";
import {
  cancelUploadOutput,
  cleanupJobIdInput,
  cleanupStatusOutput,
  completedFileOutput,
  createUploadInput,
  deleteFileOutput,
  downloadUrlOutput,
  emptyInput,
  fileIdInput,
  fileInfoOutput,
  listFilesInput,
  listFilesOutput,
  preflightInput,
  preflightOutput,
  storageStatsOutput,
  uploadIdInput,
  uploadOutput,
} from "./schemas";
import { type McpToolDeps, annotations, runTool } from "./shared";

const UPLOAD_INSTRUCTION =
  "PUT each missing part's raw bytes to part_url_template with {part_number} replaced. " +
  "Send one part in flight per bot (see part_assignments); parallelize only across bots. " +
  "Then call complete_upload.";

/** What to do next, by session state: only an active session takes parts. */
function uploadInstruction(info: UploadSessionInfo): string {
  if (info.capability !== null) return UPLOAD_INSTRUCTION;
  if (info.status === "completed") {
    return info.file_id
      ? "This upload is already completed; no parts are accepted. file_id is the file " +
          "it became (get_file_info / get_download_url while it is active)."
      : "This upload is completed but its file record is missing; no parts are accepted.";
  }
  if (info.status === "finalizing") {
    return "This upload is finalizing and accepts no parts; call complete_upload to finish it.";
  }
  if (info.status === "cancelling") {
    return "This upload is cancelling and accepts no parts; call cancel_upload to finish it.";
  }
  return `This upload is ${info.status} and accepts no parts; create a new upload.`;
}

function uploadResult(deps: McpToolDeps, info: UploadSessionInfo) {
  const base = `${deps.origin}/transfer/uploads/${info.upload_id}`;
  return {
    upload_id: info.upload_id,
    status: info.status,
    file_id: info.file_id,
    upload_url: info.capability === null ? null : `${base}?token=${info.capability}`,
    part_url_template:
      info.capability === null ? null : `${base}/{part_number}?token=${info.capability}`,
    part_upload_method: "PUT" as const,
    chunk_size: info.chunk_size,
    total_chunks: info.total_chunks,
    channel: info.channel,
    uploaded_chunks: info.uploaded_chunks,
    missing_chunks: info.missing_chunks,
    part_assignments: info.part_assignments,
    expires_at: info.expires_at,
    instruction: uploadInstruction(info),
  };
}

export function registerFileTools(server: McpServer, deps: McpToolDeps): void {
  server.registerTool(
    "create_upload",
    {
      title: "Create upload",
      description:
        "Create a resumable upload session. Returns a signed upload URL and part URL template; " +
        "file bytes are PUT over HTTP, never through MCP. Chunks are striped across bots unless " +
        "a channel is pinned. Requires uploads:create.",
      inputSchema: createUploadInput,
      outputSchema: uploadOutput,
      annotations: annotations({ readOnly: false }),
    },
    async (args) =>
      runTool(deps, "create_upload", async () =>
        uploadResult(
          deps,
          await createUpload(deps.ctx, {
            filename: args.filename,
            mime_type: args.mime_type,
            size: args.size,
            channel: args.channel,
            allow_failover: args.allow_failover,
            idempotencyKey: args.idempotency_key ?? null,
          }),
        ),
      ),
  );

  server.registerTool(
    "get_upload_status",
    {
      title: "Get upload status",
      description:
        "Get upload session status, uploaded/missing chunks, part assignments, and, while " +
        "the session still accepts parts, a fresh signed part URL template for resuming " +
        "over HTTP (null once completed or terminal; file_id is set when completed). " +
        "Requires uploads:read.",
      inputSchema: uploadIdInput,
      outputSchema: uploadOutput,
      annotations: annotations({ readOnly: true, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "get_upload_status", async () =>
        uploadResult(deps, await getUploadStatus(deps.ctx, args.upload_id)),
      ),
  );

  server.registerTool(
    "preflight_upload",
    {
      title: "Preflight upload",
      description:
        "Source-side deduplication: offer SHA-256 digests of this session's chunks " +
        "(hashed locally, at most 256 a call) and parts your own storage already " +
        "holds are adopted without sending bytes. PUT only missing_chunks, then " +
        "complete_upload. Other owners' content is never revealed or adopted. " +
        "Requires uploads:create.",
      inputSchema: preflightInput,
      outputSchema: preflightOutput,
      annotations: annotations({ readOnly: false, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "preflight_upload", async () => ({
        ...(await preflightUpload(deps.ctx, args.upload_id, args.parts)),
      })),
  );

  server.registerTool(
    "complete_upload",
    {
      title: "Complete upload",
      description:
        "Complete an upload after every part has been PUT. Verifies part count, sizes, and total " +
        "size, then creates the file. Idempotent: repeating it returns the same file. " +
        "Requires uploads:complete.",
      inputSchema: uploadIdInput,
      outputSchema: completedFileOutput,
      annotations: annotations({ readOnly: false, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "complete_upload", async () => ({
        ...(await completeUpload(deps.ctx, args.upload_id)),
      })),
  );

  server.registerTool(
    "cancel_upload",
    {
      title: "Cancel upload",
      description:
        "Cancel an upload session so no further parts are accepted. Accepted parts are queued " +
        "for Telegram cleanup. Destructive to the in-progress upload. Requires uploads:cancel.",
      inputSchema: uploadIdInput,
      outputSchema: cancelUploadOutput,
      annotations: annotations({ readOnly: false, destructive: true, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "cancel_upload", async () => {
        await cancelUpload(deps.ctx, args.upload_id);
        return { upload_id: args.upload_id, status: "cancelled" as const };
      }),
  );

  server.registerTool(
    "list_files",
    {
      title: "List files",
      description:
        "List active files, cursor-paginated (limit 1-100, default 50). Metadata only, no bytes. " +
        "Requires files:read.",
      inputSchema: listFilesInput,
      outputSchema: listFilesOutput,
      annotations: annotations({ readOnly: true, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "list_files", async () => ({
        ...(await listFiles(deps.ctx, { cursor: args.cursor ?? null, limit: args.limit })),
      })),
  );

  server.registerTool(
    "get_file_info",
    {
      title: "Get file info",
      description: "Get metadata for one active file. No bytes. Requires files:read.",
      inputSchema: fileIdInput,
      outputSchema: fileInfoOutput,
      annotations: annotations({ readOnly: true, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "get_file_info", async () => ({
        ...(await getFileInfo(deps.ctx, args.file_id)),
      })),
  );

  server.registerTool(
    "get_download_url",
    {
      title: "Get download URL",
      description:
        "Mint a short-lived signed download URL for exactly this file. Download the bytes over " +
        "HTTP (Range supported); bytes never move through MCP. The URL is a bearer credential " +
        "until it expires. Requires files:download.",
      inputSchema: fileIdInput,
      outputSchema: downloadUrlOutput,
      annotations: annotations({ readOnly: true }),
    },
    async (args) =>
      runTool(deps, "get_download_url", async () => {
        const { download_url, expires_at } = await createDownloadUrl(deps.ctx, args.file_id);
        return { download_url: `${deps.origin}${download_url}`, expires_at };
      }),
  );

  server.registerTool(
    "delete_file",
    {
      title: "Delete file",
      description:
        "Delete a file: it is hidden immediately and a cleanup job deletes its Telegram chunk " +
        "messages in the background. Destructive. Returns the cleanup job ID. " +
        "Requires files:delete.",
      inputSchema: fileIdInput,
      outputSchema: deleteFileOutput,
      annotations: annotations({ readOnly: false, destructive: true }),
    },
    async (args) =>
      runTool(deps, "delete_file", async () => ({
        file_id: args.file_id,
        ...(await deleteFile(deps.ctx, args.file_id)),
      })),
  );

  server.registerTool(
    "get_cleanup_status",
    {
      title: "Get cleanup status",
      description: "Get a cleanup job's status and per-message item outcomes. Requires files:read.",
      inputSchema: cleanupJobIdInput,
      outputSchema: cleanupStatusOutput,
      annotations: annotations({ readOnly: true, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "get_cleanup_status", async () => ({
        ...(await getCleanupJobStatus(deps.ctx, args.cleanup_job_id)),
      })),
  );

  server.registerTool(
    "get_storage_stats",
    {
      title: "Get storage stats",
      description:
        "Get storage statistics: active files/bytes, bot pool counts, cleanup queue depth. " +
        "Requires stats:read.",
      inputSchema: emptyInput,
      outputSchema: storageStatsOutput,
      annotations: annotations({ readOnly: true, idempotent: true }),
    },
    async () =>
      runTool(deps, "get_storage_stats", async () => ({ ...(await getStorageStats(deps.ctx)) })),
  );
}

// Component schemas for uploads, files, and sharing — field for field
// what the handlers return (file-routes, guest-routes, alias-routes,
// transfer-routes and their services). Unknown request fields are
// ignored by the handlers, so no schema forbids them. Examples are
// synthetic; capabilities and tokens in them are not credentials.

import { SCOPES } from "../../auth/api-tokens";
import { type JsonObject, arr, bool, dt, enumStr, int, nullable, obj, ref, str } from "./helpers";

const uploadUrl = nullable(
  str(
    "Signed part-upload base URL. PUT parts to it with /{part_number} inserted " +
      "before the query string. Null when the session accepts no parts, or the " +
      "caller may not write parts. A bearer secret until it expires — never log it.",
  ),
);
const partAssignments = arr(
  ref("PartAssignment"),
  "Per-part assigned bot. Schedule one part in flight per channel_id; " +
    "parallelize only across bots.",
);
const sha256 = { ...str("Lowercase hex SHA-256."), pattern: "^[0-9a-f]{64}$" };

export const CORE_SCHEMAS: Record<string, JsonObject> = {
  Error: obj(
    {
      error: obj(
        {
          code: str("Stable machine-readable code, e.g. not_found, session_expired."),
          message: str("Human-readable; internal and upstream bodies are never echoed."),
          request_id: str("Per-request UUID, also the log line's request_id."),
          retry_after_seconds: int(
            "Seconds to wait; present only when Telegram named a retry_after, " +
              "matching the Retry-After header.",
          ),
        },
        ["retry_after_seconds"],
      ),
    },
    [],
    "Every REST error, whatever the status.",
  ),
  Scope: enumStr([...SCOPES], "One of the 12 bearer scopes. All 12 together are root."),
  UploadStatusValue: enumStr([
    "created",
    "uploading",
    "finalizing",
    "completed",
    "cancelling",
    "cancelled",
    "expired",
    "failed",
  ]),
  PartAssignment: obj({
    part_number: int("Zero-based."),
    channel_id: str("Internal destination (bot) ID."),
    channel: str("Destination name."),
  }),
  AcceptedPart: obj({
    part_number: int(),
    size_bytes: int(),
    sha256: { ...sha256, description: "Server-computed digest of the bytes that landed." },
  }),
  CreateUploadRequest: obj(
    {
      filename: str(
        "Non-empty, at most 1024 characters. Stored sanitized (path separators, " +
          "controls, and most punctuation removed, at most 255 characters), so the " +
          "stored name may differ.",
      ),
      size: int("Exact file size in bytes. Positive; zero-byte files are rejected."),
      mime_type: str("Valid media type. Default application/octet-stream."),
      channel: str(
        "Pin every chunk to this destination, by ID or name. Omitted means striped " +
          "placement across the enabled bots. Pinned uploads never deduplicate.",
      ),
      allow_failover: bool(
        "With channel: allow re-placement if the pinned bot hard-fails. Default false.",
      ),
    },
    ["mime_type", "channel", "allow_failover"],
  ),
  UploadCreated: {
    ...obj({
      upload_id: str(),
      upload_url: uploadUrl,
      status: ref("UploadStatusValue"),
      file_id: nullable(str("The published file (same ID) once completed; else null.")),
      chunk_size: int("Bytes per part, except the last. Use this, not an assumption."),
      total_chunks: int(),
      channel: str("Primary destination name."),
      part_assignments: partAssignments,
      expires_at: dt("Fixed session expiry: part writes stop at it, cron reclaims the rest."),
    }),
    example: {
      upload_id: "upl_00000000-0000-0000-0000-000000000000",
      upload_url:
        "https://storage.example.com/transfer/uploads/upl_00000000-0000-0000-0000-000000000000?token=signed-capability-example",
      status: "created",
      file_id: null,
      chunk_size: 16777216,
      total_chunks: 3,
      channel: "bot-one",
      part_assignments: [
        { part_number: 0, channel_id: "ch_example", channel: "bot-one" },
        { part_number: 1, channel_id: "ch_example", channel: "bot-one" },
        { part_number: 2, channel_id: "ch_example", channel: "bot-one" },
      ],
      expires_at: "2026-01-01T01:00:00.000Z",
    },
  },
  UploadSession: obj(
    {
      upload_id: str(),
      chunk_size: int(),
      total_chunks: int(),
      channel: str(),
      expires_at: dt(),
      status: ref("UploadStatusValue"),
      uploaded_chunks: arr(int()),
      missing_chunks: arr(int(), "Parts still to send. This is the resume list."),
      accepted_parts: arr(
        ref("AcceptedPart"),
        "Digests of what already landed. Verify your local parts against these " +
          "before resuming, or a same-name different file mixes into one upload.",
      ),
      part_assignments: partAssignments,
      capability: nullable(
        str(
          "The signed part-write capability inside upload_url, on its own. Null " +
            "unless the session accepts parts and the caller holds uploads:create.",
        ),
      ),
      file_id: nullable(str()),
      upload_url: uploadUrl,
    },
    [],
    "Upload status. A completed session reports its published chunk map.",
  ),
  PartAccepted: obj(
    {
      upload_id: str(),
      part_number: int(),
      size_bytes: int(),
      sha256,
      status: str("Session status after this part, e.g. uploading or completed."),
      channel_id: str("Bot that actually stored the part."),
      deduplicated: bool("True when an identical stored chunk was reused."),
      part_assignments: arr(
        ref("PartAssignment"),
        "Present only when this PUT re-placed chunks after a bot failure. " +
          "Re-schedule remaining parts from it.",
      ),
    },
    ["deduplicated", "part_assignments"],
  ),
  PreflightRequest: obj({
    parts: arr(
      obj({ part_number: int(), sha256 }),
      "Digests of your local chunks, at most 4096, unique and in range. " +
        "Chunk boundaries are the session's chunk_size.",
    ),
  }),
  PreflightResult: obj({
    upload_id: str(),
    adopted_chunks: arr(int(), "Satisfied from your own stored chunks; send no bytes."),
    missing_chunks: arr(int(), "The whole session's remaining parts, not just this call."),
  }),
  CompletedFile: obj({
    file_id: str("Equals the upload ID."),
    filename: str(),
    mime_type: str(),
    size_bytes: int(),
    chunk_count: int(),
    status: str("active on first completion; a repeat reports the file's current status."),
    created_at: dt(),
  }),
  CancelledUpload: obj({ upload_id: str(), status: enumStr(["cancelled"]) }),
  FileInfo: {
    ...obj({
      file_id: str(),
      filename: str(),
      mime_type: str(),
      size_bytes: int(),
      chunk_size: int(),
      chunk_count: int(),
      status: enumStr(["active", "deleting", "deleted"]),
      created_at: dt(),
    }),
    example: {
      file_id: "upl_00000000-0000-0000-0000-000000000000",
      filename: "vacation.mp4",
      mime_type: "video/mp4",
      size_bytes: 41943040,
      chunk_size: 16777216,
      chunk_count: 3,
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
    },
  },
  FileList: obj({
    files: arr(ref("FileInfo")),
    next_cursor: nullable(str("Opaque; pass back as cursor. Null on the last page.")),
  }),
  DownloadUrl: obj({
    download_url: str(
      "Signed GET/HEAD URL, Range-capable. A bearer secret until it expires; " +
        "append &download=1 to force an attachment.",
    ),
    expires_at: dt("Instance-wide lifetime (DOWNLOAD_TTL_SECONDS), not per link."),
  }),
  DeleteAccepted: obj({
    cleanup_job_id: str("Telegram message removal is asynchronous; poll the job."),
    status: enumStr(["deleting"]),
  }),
  CleanupJob: obj({
    job_id: str(),
    file_id: nullable(str()),
    upload_id: nullable(str()),
    status: enumStr(["queued", "running", "retry_wait", "completed", "partial", "failed"]),
    attempts: int(),
    items: arr(
      obj({
        id: str(),
        storage_channel_id: str(),
        telegram_message_id: int(),
        status: enumStr(["pending", "deleted", "unavailable", "retry_wait", "failed"]),
        attempts: int(),
        last_error_code: nullable(
          str(
            "Null, or still_referenced (deleted, but the chunk was kept for " +
              "another reference), channel_missing, credential_unavailable, " +
              "authentication, permission, invalid_resource, permanent, " +
              "transient, or rate_limited.",
          ),
        ),
      }),
    ),
    created_at: dt(),
    updated_at: dt(),
  }),
  StorageStats: obj(
    {
      files: obj({ count: int(), bytes: int() }),
      channels: obj({ total: int(), enabled: int() }),
      cleanup_jobs_queued: int(),
      cleanup_jobs_retry_wait: int(),
    },
    [],
    "Instance-wide active files and bytes, whichever owner asks.",
  ),
  Invitation: obj({
    request_url: str(
      "Guest upload page with the invitation in the URL fragment. One file, " +
        "one browser, 15 minutes to redeem. A bearer secret.",
    ),
    expires_at: dt(),
    max_size_bytes: int("1 GiB, clamped to the instance maximum."),
  }),
  GuestUpload: obj(
    {
      upload_id: str(),
      upload_url: uploadUrl,
      status: ref("UploadStatusValue"),
      file_id: nullable(str()),
      chunk_size: int(),
      total_chunks: int(),
      uploaded_chunks: arr(int()),
      missing_chunks: arr(int()),
      accepted_parts: arr(ref("AcceptedPart")),
      part_assignments: arr(obj({ part_number: int(), channel_id: str() })),
      expires_at: dt(),
      guest_capability: str(
        "Redeem only: send as X-Guest-Capability for status, complete, cancel. " +
          "Expires with the session.",
      ),
    },
    ["guest_capability"],
    "What a guest may see of its session: no bot names, no owner.",
  ),
  AliasMinted: obj(
    {
      alias: str("The short name. Generated: the name is the credential. Chosen: a public name."),
      url: str("Absolute /s/… (download) or /u/… (guest upload) link."),
      expires_at: nullable(
        dt("Generated/guest: the signed expiry. Published custom name: null, no expiry."),
      ),
      custom: bool("True for a published chosen name: bytes at /s/name, publicly cached."),
      max_size_bytes: int("Guest links only."),
    },
    ["max_size_bytes"],
  ),
};

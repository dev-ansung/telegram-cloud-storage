// Component schemas for tokens, channels, admin files, and telemetry
// — field for field what token-routes, channel-routes, admin-file-
// routes, and telemetry/routes return. Bot tokens are write-only here:
// no response schema carries one, because no response does.

import { type JsonObject, arr, bool, dt, enumStr, int, nullable, obj, ref, str } from "./helpers";

const counts = (description: string): JsonObject => ({
  type: "object",
  description,
  additionalProperties: { type: "integer" },
});

export const ADMIN_SCHEMAS: Record<string, JsonObject> = {
  Me: obj({
    id: str("Token ID."),
    name: str(),
    scopes: arr(ref("Scope")),
    owner_id: str(),
    owner_name: str(),
  }),
  ApiToken: obj(
    {
      id: str(),
      name: str(),
      scopes: arr(ref("Scope")),
      created_at: dt(),
      last_used_at: nullable(dt("Updated at most every five minutes.")),
      expires_at: nullable(dt()),
      owner_id: str(),
      owner_name: str(),
      token_suffix: nullable(
        str(
          "Last four characters, to tell tokens apart. Null only for a token " +
            "created before suffixes and not used since; it fills in on next use.",
        ),
      ),
    },
    [],
    "Never the plaintext, never the hash — the last four characters only.",
  ),
  TokenList: obj({
    tokens: arr(ref("ApiToken"), "Active tokens only."),
    owners: arr(obj({ id: str(), name: str() })),
  }),
  CreateTokenRequest: obj(
    {
      name: str("1-128 characters."),
      preset: enumStr(
        ["admin", "files", "upload_download", "read_only"],
        "admin = all 12 scopes; files = uploads + read/download/delete; " +
          "upload_download = uploads + read/download; read_only = files:read + " +
          "files:download. Ignored when scopes is sent.",
      ),
      scopes: arr(ref("Scope"), "Explicit scopes, at least one. Wins over preset."),
      value: str(
        "Chosen token value instead of a generated one: at least 12 characters " +
          "(16 for a full-scope token), at most 256 printable ASCII, no spaces or " +
          "quotes, not a common password. Generated is the strong path.",
      ),
      expires_at: nullable(dt("ISO date-time; null or omitted never expires.")),
      owner_id: str(
        "Existing owner — the token reaches that owner's files. Neither owner " +
          "field means the caller's own owner, not isolation.",
      ),
      owner_name: str(
        "Creates the owner, reusing a case-insensitive name match. With owner_id, " +
          "the two must agree.",
      ),
    },
    ["preset", "scopes", "value", "expires_at", "owner_id", "owner_name"],
    "One of preset or scopes is required.",
  ),
  CreatedToken: obj({
    id: str(),
    name: str(),
    scopes: arr(ref("Scope")),
    created_at: dt(),
    expires_at: nullable(dt()),
    owner_id: str(),
    owner_name: str(),
    token_suffix: str("Last four characters of the token."),
    token: str(
      "Plaintext bearer token, shown exactly once. Only its hash and last four are stored.",
    ),
  }),
  Channel: obj(
    {
      id: str("Internal destination ID (ch_…)."),
      name: str(),
      chat_id: str("Telegram channel ID."),
      bot_identity_id: str(),
      telegram_bot_id: str(),
      bot_username: nullable(str()),
      current_credential_id: str(),
      credential_configured: bool(),
      enabled: bool(),
      priority: int("1-1000; placement weight."),
      created_at: dt(),
      updated_at: dt(),
    },
    [],
    "One bot into one private channel. Safe metadata only.",
  ),
  CreateChannelRequest: obj(
    {
      chat_id: str(
        "Telegram channel ID (a number, e.g. -100…) or @username. Public channels " +
          "are refused: anyone could read the stored chunks.",
      ),
      bot_token: str("From BotFather. Encrypted at rest, never returned."),
      name: str("1-128 characters, unique. Blank defaults to the bot's username."),
      priority: int("1-1000, default 100."),
      enabled: bool("Default true."),
    },
    ["name", "priority", "enabled"],
  ),
  UpdateChannelRequest: obj(
    {
      name: str(),
      chat_id: str(
        "Refused with 409 channel_in_use while the destination still stores chunks, " +
          "upload parts, or pending cleanup in its current chat.",
      ),
      priority: int("1-1000."),
      enabled: bool(),
    },
    ["name", "chat_id", "priority", "enabled"],
  ),
  ChannelHealth: obj(
    {
      channel_id: str(),
      channel_name: str(),
      bot_username: nullable(str()),
      telegram_bot_id: str(),
      reachable: bool("getMe and getChat succeeded right now. Nothing is polled or stored."),
      last_checked_at: dt(),
      error: str("Short safe message when unreachable."),
    },
    ["error"],
  ),
  Credential: obj({
    credential_id: str(),
    bot_identity_id: str(),
    version: int(),
    status: str(),
    created_at: dt(),
  }),
  AdminFile: obj({
    file_id: str(),
    filename: str(),
    mime_type: str(),
    size_bytes: int(),
    chunk_size: int(),
    chunk_count: int(),
    status: enumStr(["active", "deleting", "deleted"]),
    created_at: dt(),
    deleted_at: nullable(dt()),
    owner_id: nullable(str("Null is the system (telemetry archives).")),
    owner_name: nullable(str()),
    bot_count: int(),
    bot_name: nullable(str("Only when exactly one bot holds the file.")),
    cleanup: nullable(obj({ job_id: str(), status: nullable(str()) })),
  }),
  AdminFilePage: obj({
    files: arr(ref("AdminFile")),
    page: int(),
    page_size: int(),
    total: int(),
    total_pages: int(),
  }),
  FileMetadata: {
    allOf: [
      ref("AdminFile"),
      obj({
        manifest_hash: str(
          "SHA-256 of the chunk map (one part:sha256:size line per chunk). " +
            "Not the file's SHA-256 — the server never sees the file in order.",
        ),
        uploaded_by: nullable(obj({ token_id: str(), token_name: nullable(str()) })),
        chunks: arr(
          obj({
            part_number: int(),
            size_bytes: int(),
            sha256: str(),
            bot_name: nullable(str()),
            bot_username: nullable(str()),
            credential_version: nullable(int()),
            telegram_message_id: int(),
            physical_chunk_id: nullable(str()),
            physical_status: nullable(str()),
            live_references: int("Files and live sessions sharing this chunk."),
            created_at: dt(),
          }),
        ),
      }),
    ],
  },
  TelemetryEvent: obj(
    {
      id: str(),
      created_at: dt(),
      day: str("UTC day, YYYY-MM-DD."),
      request_id: str(),
      seq: int(),
      category: enumStr(["http", "telegram", "db", "system"]),
      name: str("Route pattern or operation name; never a raw path, query, or secret."),
      outcome: enumStr(["ok", "error", "disconnected"]),
      duration_ms: int(),
      status_code: nullable(int()),
      error_code: nullable(str()),
      actor_token_id: nullable(str()),
      channel_id: nullable(str()),
      resource_id: nullable(str()),
      bytes: nullable(int()),
      detail: {
        type: "object",
        description:
          "Small bounded facts: auth type, scope, and the DB/Telegram calls folded into this row (db_calls, telegram_calls, first error). No bodies or filenames.",
        additionalProperties: { type: ["string", "number", "boolean", "null"] },
      },
    },
    [],
    "Local telemetry only; there is no phone-home.",
  ),
  TelemetryEvents: obj({
    day: str(),
    source: enumStr(["hot", "archive"]),
    total: int("After filters, before paging."),
    limit: int(),
    offset: int(),
    events: arr(ref("TelemetryEvent"), "Newest first."),
  }),
  TelemetrySummary: obj({
    day: str(),
    source: enumStr(["hot", "archive"]),
    total: int(),
    by_category: counts("Events per category."),
    by_outcome: counts("Events per outcome."),
    http_status_classes: counts("HTTP events per status class, e.g. 2xx."),
    telegram_calls: int(),
    telegram_errors: int(),
    db_calls: int(),
    audit_events: int("Authenticated mutating HTTP events."),
    bytes: int(),
    duration_ms_total: int(),
    duration_ms_max: int(),
  }),
  TelemetryArchive: obj({
    day: str(),
    file_id: nullable(str()),
    filename: nullable(str()),
    status: enumStr(["pending", "complete", "failed"]),
    row_count: int(),
    plaintext_bytes: int(),
    ciphertext_bytes: int(),
    sha256: str(),
    schema_version: int(),
    key_version: str(),
    error_code: nullable(str()),
    created_at: dt(),
    updated_at: dt(),
  }),
};

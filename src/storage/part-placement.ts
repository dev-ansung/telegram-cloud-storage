// Per-part placement snapshot and mid-upload bot failover
// (TECHNICAL.md §5). A striped session persists one assignment row per
// part; clients schedule one part in flight per bot from that map.
// When a bot hard-fails mid-upload, its unlanded chunks are re-placed
// onto the session's remaining healthy candidates and the part PUT
// retries inside the same request — the client sees one slow part,
// not an error. Landed parts never move; their provenance is final.

import type { AppContext } from "../context";
import { nowIso } from "../context";
import {
  insertPartAssignments,
  listPartAssignments,
  updatePartAssignments,
} from "../db/assignments";
import {
  type UploadSessionRow,
  findChannelById,
  listFileChunks,
  listStorageChannels,
  listUploadCandidates,
  listUploadParts,
  setCandidateState,
} from "../db/repositories";
import { HttpError, sanitizeFilename, upstreamError } from "../http/errors";
import type { PoolEntry } from "../pool/router";
import { buildChannelClient } from "../pool/service";
import { assignParts } from "../pool/striping";
import { TelegramError } from "../telegram/client";
import { uploadDocument } from "../telegram/upload";

/** One part's assigned bot, as exposed in upload create/status. */
export interface PartAssignmentInfo {
  part_number: number;
  channel_id: string;
  channel: string;
}

/**
 * The session's current part→bot map. Assignment rows win; landed
 * parts report their recorded origin; sessions from before striping
 * (no rows) report their active channel for every part, and completed
 * sessions report the file chunk origins.
 */
export async function currentAssignments(
  ctx: AppContext,
  session: UploadSessionRow,
): Promise<PartAssignmentInfo[]> {
  const [rows, parts, channels] = await Promise.all([
    listPartAssignments(ctx.db, session.id),
    listUploadParts(ctx.db, session.id),
    listStorageChannels(ctx.db),
  ]);
  const nameById = new Map(channels.map((c) => [c.id, c.name]));
  const byPart = new Map<number, string>();
  for (const row of rows) byPart.set(row.part_number, row.storage_channel_id);
  for (const part of parts) byPart.set(part.part_number, part.storage_channel_id);
  if (byPart.size === 0 && session.status === "completed") {
    for (const chunk of await listFileChunks(ctx.db, session.id)) {
      byPart.set(chunk.part_number, chunk.storage_channel_id);
    }
  }
  const out: PartAssignmentInfo[] = [];
  for (let part = 0; part < session.total_chunks; part++) {
    const channelId = byPart.get(part) ?? session.active_channel_id;
    out.push({
      part_number: part,
      channel_id: channelId,
      channel: nameById.get(channelId) ?? channelId,
    });
  }
  return out;
}

async function assignedChannelId(
  ctx: AppContext,
  session: UploadSessionRow,
  partNumber: number,
): Promise<string> {
  const rows = await listPartAssignments(ctx.db, session.id);
  return (
    rows.find((r) => r.part_number === partNumber)?.storage_channel_id ?? session.active_channel_id
  );
}

/** Snapshot candidates that may still take chunks: not failed, enabled. */
async function healthyCandidates(
  ctx: AppContext,
  session: UploadSessionRow,
  excludeChannelId: string,
): Promise<PoolEntry[]> {
  const candidates = await listUploadCandidates(ctx.db, session.id);
  const healthy: PoolEntry[] = [];
  for (const candidate of candidates) {
    if (candidate.storage_channel_id === excludeChannelId) continue;
    if (candidate.state === "failed" || candidate.state === "exhausted") continue;
    const channel = await findChannelById(ctx.db, candidate.storage_channel_id);
    if (!channel || channel.enabled !== 1) continue;
    healthy.push({ id: channel.id, name: channel.name, priority: channel.priority });
  }
  return healthy;
}

/**
 * Mark a bot failed for this session and re-place its unlanded chunks
 * across the remaining healthy candidates (weighted round-robin),
 * updating the persisted snapshot. Returns the channel the given part
 * should retry on, or null when no healthy bot remains (assignments
 * are left untouched so a later resume can retry).
 */
async function reassignFailedBot(
  ctx: AppContext,
  session: UploadSessionRow,
  failedChannelId: string,
  partNumber: number,
  failureCode: string,
): Promise<string | null> {
  const now = nowIso(ctx);
  await setCandidateState(ctx.db, session.id, failedChannelId, "failed", failureCode, now);
  const [rows, parts] = await Promise.all([
    listPartAssignments(ctx.db, session.id),
    listUploadParts(ctx.db, session.id),
  ]);
  const landed = new Set(parts.map((p) => p.part_number));
  const unlanded =
    rows.length > 0
      ? rows
          .filter((r) => r.storage_channel_id === failedChannelId && !landed.has(r.part_number))
          .map((r) => r.part_number)
      : Array.from({ length: session.total_chunks }, (_, i) => i).filter((i) => !landed.has(i));
  if (!unlanded.includes(partNumber)) {
    // A concurrent request already re-placed this part.
    const current = await assignedChannelId(ctx, session, partNumber);
    return current === failedChannelId ? null : current;
  }
  const healthy = await healthyCandidates(ctx, session, failedChannelId);
  if (healthy.length === 0) return null;
  const targets = assignParts(healthy, unlanded.length);
  const updates = unlanded.map((part, i) => ({
    part_number: part,
    storage_channel_id: targets[i] ?? (healthy[0] as PoolEntry).id,
  }));
  if (rows.length > 0) {
    await updatePartAssignments(ctx.db, session.id, updates, now);
  } else {
    // Pre-striping session: materialize rows for the unlanded parts.
    await insertPartAssignments(
      ctx.db,
      updates.map((u) => ({ upload_id: session.id, ...u, updated_at: now })),
    );
  }
  for (const target of new Set(updates.map((u) => u.storage_channel_id))) {
    await setCandidateState(ctx.db, session.id, target, "active", null, now);
  }
  return updates.find((u) => u.part_number === partNumber)?.storage_channel_id ?? null;
}

export interface UploadedPart {
  channel: { id: string; chat_id: string };
  credential: { id: string };
  fileId: string;
  messageId: number;
  /** True when this PUT re-placed chunks after a bot failure. */
  reassigned: boolean;
}

const HARD_FAILURES = new Set(["authentication", "permission", "invalid_resource", "permanent"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Classify an upload attempt failure; a missing channel/credential is
 * a hard failure of that bot, anything unclassified is transient. */
function failureKind(error: unknown): string {
  if (error instanceof TelegramError) return error.kind;
  if (error instanceof HttpError && error.status === 404) return "invalid_resource";
  return "transient";
}

/**
 * What Telegram is told this document is (§8.9). Opaque by default:
 * a random name and binary MIME reveal neither the file's name, its
 * part count, nor which chunks belong together; the chunk map in D1
 * is the only place that knows. TELEGRAM_PRESERVE_FILENAMES lifts
 * that for one case — a newly sent single-part document whose session
 * an authenticated token created, single-request and multipart
 * alike, because both land here. `created_by_token_id` is the
 * provenance: guest sessions (an owner, no actor), system uploads
 * (neither), and pre-0005 sessions all
 * carry null, so they stay opaque, as does every multi-part file.
 * The session row was sanitized and MIME-validated at creation;
 * re-sanitizing the name keeps a legacy or hand-edited row safe too
 * (paths, control characters, and length capped, "file" fallback).
 * Dedup never reaches here, so the first physical upload wins and a
 * flag change touches future sends only; D1 stays authoritative for
 * each logical name and type, and nothing reads the name back.
 */
function documentIdentity(
  ctx: AppContext,
  session: UploadSessionRow,
): { filename: string; mimeType: string } {
  const preserve =
    ctx.config.telegramPreserveFilenames &&
    session.total_chunks === 1 &&
    Boolean(session.created_by_token_id);
  return preserve
    ? { filename: sanitizeFilename(session.filename), mimeType: session.mime_type }
    : { filename: `chunk_${crypto.randomUUID()}.bin`, mimeType: "application/octet-stream" };
}

async function attemptUpload(
  ctx: AppContext,
  session: UploadSessionRow,
  bytes: Uint8Array,
  channelId: string,
): Promise<Omit<UploadedPart, "reassigned">> {
  const { channel, credential, client } = await buildChannelClient(ctx, channelId);
  const { filename, mimeType } = documentIdentity(ctx, session);
  const uploaded = await uploadDocument(client, channel.chat_id, bytes, filename, mimeType);
  return { channel, credential, fileId: uploaded.fileId, messageId: uploaded.messageId };
}

/**
 * Decide what a failed attempt means: retry the same bot, a channel
 * id to retry on after re-placement, or a thrown upstream error.
 */
async function channelAfterFailure(
  ctx: AppContext,
  session: UploadSessionRow,
  partNumber: number,
  channelId: string,
  error: unknown,
  transientRetries: number,
): Promise<string> {
  const kind = failureKind(error);
  if (kind === "rate_limited") {
    // Keep Telegram's retry_after through the 502 remap: it reaches
    // the client as Retry-After + retry_after_seconds, not a guess.
    throw upstreamError(
      "Telegram upload failed (rate_limited); retry the part later",
      error instanceof TelegramError ? error.retryAfterSeconds : undefined,
    );
  }
  if (kind === "transient" && transientRetries < ctx.config.maxPartRetries) {
    await sleep(Math.min(100 * 2 ** (transientRetries + 1), 1000));
    return channelId;
  }
  if (kind !== "transient" && !HARD_FAILURES.has(kind)) {
    throw upstreamError(`Telegram upload failed (${kind})`);
  }
  const next = await reassignFailedBot(ctx, session, channelId, partNumber, kind);
  if (next === null) {
    throw upstreamError(
      `Telegram upload failed (${kind}) and no healthy bot remains for this upload; the session can be resumed later`,
    );
  }
  return next;
}

/**
 * Upload one part to its assigned bot, outside any D1 transaction
 * (§7.3). Transient Telegram failures retry the same bot with bounded
 * backoff (the client already retried underneath); hard failures —
 * and transient failures that exhaust those retries — re-place the
 * bot's unlanded chunks and retry here. Rate limiting never triggers
 * re-placement: the client retries the PUT later instead.
 */
export async function uploadPartWithFailover(
  ctx: AppContext,
  session: UploadSessionRow,
  partNumber: number,
  bytes: Uint8Array,
): Promise<UploadedPart> {
  let channelId = await assignedChannelId(ctx, session, partNumber);
  let reassigned = false;
  let transientRetries = 0;
  for (;;) {
    try {
      const uploaded = await attemptUpload(ctx, session, bytes, channelId);
      return { ...uploaded, reassigned };
    } catch (error) {
      const next = await channelAfterFailure(
        ctx,
        session,
        partNumber,
        channelId,
        error,
        transientRetries,
      );
      if (next === channelId) {
        transientRetries += 1;
      } else {
        channelId = next;
        reassigned = true;
        transientRetries = 0;
      }
    }
  }
}

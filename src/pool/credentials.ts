// Immutable credential versions and rotation lifecycle (TECHNICAL.md §4.3).
// Rotation creates a new version; it never mutates an old version in
// place. Historical chunk rows keep referencing the credential version
// that originally uploaded them. Retiring a version is rejected while
// any retained chunk, upload part, or active cleanup item references it.
// A token that resolves to a different bot identity is a different bot:
// it is never attached to old chunk origins.

import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { buildAad, decryptCredential, encryptCredential } from "../crypto/envelope";
import { sha256Hex } from "../crypto/utils";
import {
  type BotCredentialRow,
  type StorageChannelRow,
  countCredentialReferences,
  findBotIdentityById,
  findChannelById,
  findCredentialById,
  insertBotCredential,
  maxCredentialVersion,
  setCredentialStatus,
  updateChannelSettings,
} from "../db/repositories";
import { HttpError } from "../http/errors";

export interface DecryptedCredential {
  row: BotCredentialRow;
  token: string;
}

export async function encryptAndStoreCredential(
  ctx: AppContext,
  botIdentityId: string,
  token: string,
): Promise<BotCredentialRow> {
  const version = (await maxCredentialVersion(ctx.db, botIdentityId)) + 1;
  const id = newId("cred_");
  const aad = buildAad(id, botIdentityId, version);
  const encrypted = await encryptCredential(token, aad, ctx.masterKey, ctx.masterKeyVersion);
  const row: BotCredentialRow = {
    id,
    bot_identity_id: botIdentityId,
    version,
    token_ciphertext: encrypted.ciphertext,
    token_nonce: encrypted.nonce,
    key_version: encrypted.keyVersion,
    token_fingerprint: await sha256Hex(token),
    status: "active",
    created_at: nowIso(ctx),
    retired_at: null,
  };
  await insertBotCredential(ctx.db, row);
  return row;
}

export async function decryptCredentialRow(
  ctx: AppContext,
  row: BotCredentialRow,
): Promise<string> {
  const aad = buildAad(row.id, row.bot_identity_id, row.version);
  return decryptCredential(
    { ciphertext: row.token_ciphertext, nonce: row.token_nonce, keyVersion: row.key_version },
    aad,
    ctx.masterKey,
  );
}

export async function decryptCredentialById(
  ctx: AppContext,
  credentialId: string,
): Promise<DecryptedCredential> {
  const row = await findCredentialById(ctx.db, credentialId);
  if (!row) throw new HttpError(404, "not_found", "Credential version not found");
  return { row, token: await decryptCredentialRow(ctx, row) };
}

/** Decrypt the channel's current credential version. */
export async function decryptChannelCredential(
  ctx: AppContext,
  channel: StorageChannelRow,
): Promise<DecryptedCredential> {
  return decryptCredentialById(ctx, channel.current_credential_id);
}

export async function rotateCredential(
  ctx: AppContext,
  channelId: string,
  newToken: string,
): Promise<BotCredentialRow> {
  const channel = await findChannelById(ctx.db, channelId);
  if (!channel) throw new HttpError(404, "not_found", "Channel not found");
  const identity = await findBotIdentityById(ctx.db, channel.bot_identity_id);
  if (!identity) throw new HttpError(404, "not_found", "Bot identity not found");
  // Validate the new token and confirm it is the SAME bot identity.
  const client = ctx.telegramFactory(newToken, ctx.config.maxConcurrentTelegramOperations, {
    channelId,
  });
  const me = await client.getMe();
  if (String(me.id) !== identity.telegram_bot_id) {
    throw new HttpError(
      422,
      "bot_identity_mismatch",
      "The supplied token belongs to a different bot identity and cannot be attached to this channel",
    );
  }
  const row = await encryptAndStoreCredential(ctx, identity.id, newToken);
  await updateChannelSettings(ctx.db, channel.id, {
    current_credential_id: row.id,
    updated_at: nowIso(ctx),
  });
  return row;
}

/**
 * Retire a credential version only when it belongs to the named
 * channel's bot identity. The channel ID is never trusted on its own:
 * a credential from a different bot is rejected, not retired.
 */
export async function retireChannelCredential(
  ctx: AppContext,
  channelId: string,
  credentialId: string,
): Promise<void> {
  const channel = await findChannelById(ctx.db, channelId);
  if (!channel) throw new HttpError(404, "not_found", "Channel not found");
  const credential = await findCredentialById(ctx.db, credentialId);
  if (!credential) throw new HttpError(404, "not_found", "Credential version not found");
  if (credential.bot_identity_id !== channel.bot_identity_id) {
    throw new HttpError(
      422,
      "bot_identity_mismatch",
      "Credential version does not belong to this channel's bot identity",
    );
  }
  await retireCredential(ctx, credentialId);
}

export async function retireCredential(ctx: AppContext, credentialId: string): Promise<void> {
  const row = await findCredentialById(ctx.db, credentialId);
  if (!row) throw new HttpError(404, "not_found", "Credential version not found");
  if (row.status === "retired") return;
  const references = await countCredentialReferences(ctx.db, credentialId);
  if (references > 0) {
    throw new HttpError(
      409,
      "credential_in_use",
      "Credential version is still referenced by retained chunks, upload parts, or active cleanup items",
    );
  }
  await setCredentialStatus(ctx.db, credentialId, "retired", nowIso(ctx));
}

// Channel ID discovery through the bot's own getUpdates.
//
// No third-party chat-ID helpers, no MTProto, no webhook deletion, no
// drop_pending_updates. If a webhook is set or another client is
// polling (409), the wizard stops consuming updates and offers a
// manually entered ID. Pre-existing updates are drained only with
// consent, then the user posts a one-time marker and only an exact,
// fresh channel post matches — never an arbitrary old post.

import { SetupError } from "./redact.mjs";
import { TelegramError, parseChatId } from "./telegram.mjs";

export const MARKER_TIMEOUT_MS = 90_000;
// Channel posts timestamped a little before we printed the marker can
// just be clock skew; anything older predates the marker.
const SKEW_SECONDS = 60;

/** The channel ID if this update is an exact, fresh marker post, else null. */
export function matchMarker(update, marker, issuedAtSeconds) {
  const post = update?.channel_post;
  if (!post || post.chat?.type !== "channel") return null;
  if (typeof post.text !== "string" || post.text.trim() !== marker) return null;
  if (!Number.isSafeInteger(post.date) || post.date < issuedAtSeconds - SKEW_SECONDS) return null;
  return Number.isSafeInteger(post.chat.id) ? post.chat.id : null;
}

async function getUpdates(telegram, params) {
  try {
    return await telegram.call("getUpdates", params);
  } catch (error) {
    if (error instanceof TelegramError && error.code === 409) {
      throw new SetupError(
        "Another client is polling this bot's updates (409 Conflict), or a " +
          "webhook is active. Stop the other client, use a dedicated new bot, " +
          "or rerun setup and enter the channel ID manually.",
      );
    }
    throw error;
  }
}

/**
 * Consume updates that predate the marker, with consent. Returns the
 * next offset, or null when the user declines (manual ID instead).
 */
async function drainPending(ctx, telegram) {
  let updates = await getUpdates(telegram, { timeout: 0, limit: 100 });
  if (updates.length === 0) return undefined;
  const ok = await ctx.ui.confirm(
    `This bot has ${updates.length}+ pending update(s). Setup must consume them so an old post cannot be mistaken for your channel. Consume them?`,
  );
  if (!ok) return null;
  let offset;
  for (let round = 0; round < 20 && updates.length > 0; round++) {
    offset = Math.max(...updates.map((u) => u.update_id)) + 1;
    updates = await getUpdates(telegram, { timeout: 0, limit: 100, offset });
  }
  return offset;
}

async function askManualChatId(ctx, reason) {
  ctx.ui.log(reason);
  for (;;) {
    const answer = await ctx.ui.ask(
      "Enter the numeric channel ID (e.g. -1001234567890), or blank to stop:",
    );
    if (!answer) throw new SetupError("No channel ID given. Rerun setup when ready.");
    const chatId = parseChatId(answer);
    if (chatId !== null) return chatId;
    ctx.ui.log("That is not a signed numeric channel ID.");
  }
}

/**
 * Discover the channel ID: marker post when possible, manual entry
 * when a webhook exists, consent is declined, or the marker times out.
 */
export async function discoverChannel(ctx, telegram) {
  const webhook = await telegram.call("getWebhookInfo");
  if (webhook?.url) {
    return askManualChatId(
      ctx,
      "This bot already has a webhook, so setup will not consume its updates " +
        "(and will never delete the webhook). Use a dedicated new bot, or " +
        "enter the channel ID yourself.",
    );
  }
  const drained = await drainPending(ctx, telegram);
  if (drained === null) return askManualChatId(ctx, "Pending updates left untouched.");

  const marker = `tcs-setup-${ctx.random(6).toString("hex")}`;
  const issuedAt = Math.floor(ctx.now() / 1000);
  ctx.ui.log(
    `\nPost exactly this message in your private channel now:\n\n  ${marker}\n\nWaiting up to 90 seconds… (you can delete the post afterwards)`,
  );
  let offset = drained;
  const deadline = ctx.now() + MARKER_TIMEOUT_MS;
  while (ctx.now() < deadline) {
    const remaining = Math.ceil((deadline - ctx.now()) / 1000);
    const updates = await getUpdates(telegram, {
      timeout: Math.min(20, Math.max(1, remaining)),
      allowed_updates: ["channel_post"],
      ...(offset === undefined ? {} : { offset }),
    });
    for (const update of updates) {
      offset = Math.max(offset ?? 0, update.update_id + 1);
      const chatId = matchMarker(update, marker, issuedAt);
      if (chatId !== null) {
        // Confirm the offset so the marker is not redelivered later.
        await getUpdates(telegram, { timeout: 0, offset }).catch(() => []);
        return chatId;
      }
    }
    if (updates.length === 0) await ctx.sleep(250);
  }
  return askManualChatId(
    ctx,
    "No marker post arrived within 90 seconds. Check the bot is an " +
      "administrator of the channel and the post matched exactly, rerun " +
      "setup to retry, or enter the ID now.",
  );
}

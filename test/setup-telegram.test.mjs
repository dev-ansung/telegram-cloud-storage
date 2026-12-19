// Telegram setup: token validation, marker discovery, permissions.

import { describe, expect, it } from "vitest";
import { discoverChannel, matchMarker } from "../scripts/setup/discovery.mjs";
import {
  createTelegram,
  getBot,
  parseChatId,
  probeChannel,
  verifyChannel,
} from "../scripts/setup/telegram.mjs";
import { BOT_TOKEN, makeCtx, telegramFetch, tgErr, tgOk } from "./setup-helpers.mjs";

const MARKER = "tcs-setup-abcdef123456";
const ISSUED = 1_700_000_000;
const post = (overrides = {}) => ({
  update_id: 10,
  channel_post: {
    text: MARKER,
    date: ISSUED + 5,
    chat: { id: -1001234567890, type: "channel", title: "Files" },
    ...overrides,
  },
});

describe("marker matching", () => {
  it("matches an exact fresh channel post", () => {
    expect(matchMarker(post(), MARKER, ISSUED)).toBe(-1001234567890);
    expect(matchMarker(post({ text: ` ${MARKER}\n` }), MARKER, ISSUED)).toBe(-1001234567890);
  });
  it("rejects old posts, near misses, and non-channels", () => {
    expect(matchMarker(post({ date: ISSUED - 3600 }), MARKER, ISSUED)).toBeNull();
    expect(matchMarker(post({ text: `${MARKER} please` }), MARKER, ISSUED)).toBeNull();
    expect(matchMarker(post({ text: "tcs-setup-other" }), MARKER, ISSUED)).toBeNull();
    expect(matchMarker(post({ chat: { id: -1, type: "supergroup" } }), MARKER, ISSUED)).toBeNull();
    expect(matchMarker({ update_id: 1, message: post().channel_post }, MARKER, ISSUED)).toBeNull();
  });
});

describe("token validation", () => {
  it("distinguishes an invalid token and never leaks it", async () => {
    const ctx = makeCtx({ fetch: telegramFetch(() => tgErr(401, "Unauthorized")) });
    const telegram = createTelegram(ctx, BOT_TOKEN);
    await expect(getBot(telegram)).rejects.toThrow(/rejected that bot token \(401\)/);
  });
  it("redacts the token-bearing URL out of fetch errors", async () => {
    const ctx = makeCtx({
      fetch: async (url) => {
        throw new Error(`fetch failed for ${url}`);
      },
    });
    const telegram = createTelegram(ctx, BOT_TOKEN);
    const error = await telegram.call("getMe").catch((e) => e);
    expect(error.message).not.toContain(BOT_TOKEN);
    expect(error.message).toContain("[redacted]");
  });
  it("rejects a non-bot token", async () => {
    const ctx = makeCtx({ fetch: telegramFetch(() => tgOk({ id: 1, is_bot: false })) });
    await expect(getBot(createTelegram(ctx, BOT_TOKEN))).rejects.toThrow(/does not belong/);
  });
});

describe("discovery", () => {
  it("drains with consent, then matches only the new marker", async () => {
    const calls = [];
    let polls = 0;
    const ctx = makeCtx({
      queues: { confirm: [true] },
      fetch: telegramFetch((method, params) => {
        if (method === "getWebhookInfo") return tgOk({ url: "" });
        // One pending old post, then empty, then the marker post.
        if (params.offset === undefined && polls++ === 0) return tgOk([post({ date: 1 })]);
        if (params.allowed_updates) {
          const marker = ctx.logs.join("\n").match(/tcs-setup-[0-9a-f]+/)[0];
          return tgOk([
            { ...post(), update_id: 11, channel_post: { ...post().channel_post, text: marker } },
          ]);
        }
        return tgOk([]);
      }, calls),
    });
    expect(await discoverChannel(ctx, createTelegram(ctx, BOT_TOKEN))).toBe(-1001234567890);
    const markerPoll = calls.find((c) => c.params.allowed_updates);
    expect(markerPoll.params.allowed_updates).toEqual(["channel_post"]);
    expect(markerPoll.params.offset).toBe(11); // advanced past the old post
    expect(JSON.stringify(calls.map((c) => c.params))).not.toContain("drop_pending");
  });

  it("does not consume updates when a webhook is set", async () => {
    const calls = [];
    const ctx = makeCtx({
      queues: { ask: ["-100999"] },
      fetch: telegramFetch((method) => {
        if (method === "getWebhookInfo") return tgOk({ url: "https://example.com/hook" });
        throw new Error("must not poll");
      }, calls),
    });
    expect(await discoverChannel(ctx, createTelegram(ctx, BOT_TOKEN))).toBe(-100999);
    expect(calls.map((c) => c.method)).toEqual(["getWebhookInfo"]);
  });

  it("leaves pending updates alone without consent", async () => {
    const ctx = makeCtx({
      queues: { confirm: [false], ask: ["-100555"] },
      fetch: telegramFetch((method) =>
        method === "getWebhookInfo" ? tgOk({ url: "" }) : tgOk([post()]),
      ),
    });
    expect(await discoverChannel(ctx, createTelegram(ctx, BOT_TOKEN))).toBe(-100555);
  });

  it("explains a 409 polling conflict", async () => {
    const ctx = makeCtx({
      fetch: telegramFetch((method) =>
        method === "getWebhookInfo" ? tgOk({ url: "" }) : tgErr(409, "Conflict: terminated"),
      ),
    });
    await expect(discoverChannel(ctx, createTelegram(ctx, BOT_TOKEN))).rejects.toThrow(
      /Another client is polling.*409/,
    );
  });

  it("times out after 90s and offers manual entry", async () => {
    const ctx = makeCtx({
      queues: { ask: ["-100777"] },
      fetch: telegramFetch((method, params) => {
        if (method === "getWebhookInfo") return tgOk({ url: "" });
        if (params.timeout) ctx.clock.t += params.timeout * 1000; // long poll elapsed
        return tgOk([]);
      }),
    });
    expect(await discoverChannel(ctx, createTelegram(ctx, BOT_TOKEN))).toBe(-100777);
    expect(ctx.logs.join("\n")).toContain("90 seconds");
  });
});

describe("channel permissions", () => {
  const bot = { id: 42, username: "files_bot" };
  const withMember = (member, chat = { type: "channel", title: "Files" }) =>
    makeCtx({
      fetch: telegramFetch((method) => (method === "getChat" ? tgOk(chat) : tgOk(member))),
    });

  it("accepts an administrator who can post and delete", async () => {
    const ctx = withMember({
      status: "administrator",
      can_post_messages: true,
      can_delete_messages: true,
    });
    expect(await verifyChannel(createTelegram(ctx, BOT_TOKEN), bot, -1001)).toEqual({
      title: "Files",
    });
  });
  it("names the exact missing permissions", async () => {
    const ctx = withMember({
      status: "administrator",
      can_post_messages: true,
      can_delete_messages: false,
    });
    await expect(verifyChannel(createTelegram(ctx, BOT_TOKEN), bot, -1001)).rejects.toThrow(
      /Delete Messages \(can_delete_messages\)/,
    );
    const member = withMember({ status: "member" });
    await expect(verifyChannel(createTelegram(member, BOT_TOKEN), bot, -1001)).rejects.toThrow(
      /administrator status/,
    );
  });
  it("rejects a group chat", async () => {
    const ctx = withMember({ status: "administrator" }, { type: "supergroup" });
    await expect(verifyChannel(createTelegram(ctx, BOT_TOKEN), bot, -1001)).rejects.toThrow(
      /not a channel/,
    );
  });
  it("reports a probe it could not delete", async () => {
    const ctx = makeCtx({
      fetch: telegramFetch((method) =>
        method === "sendMessage" ? tgOk({ message_id: 7 }) : tgErr(400, "cannot delete"),
      ),
    });
    await probeChannel(ctx, createTelegram(ctx, BOT_TOKEN), -1001);
    expect(ctx.logs.join("\n")).toContain("message 7");
  });
  it("parses only signed safe chat IDs", () => {
    expect(parseChatId(" -1001234567890 ")).toBe(-1001234567890);
    expect(parseChatId("@channel")).toBeNull();
    expect(parseChatId("ch_abc")).toBeNull();
    expect(parseChatId("99999999999999999999")).toBeNull();
  });
});

describe("public channels are rejected", () => {
  const bot = { id: 42, username: "files_bot" };
  const admin = { status: "administrator", can_post_messages: true, can_delete_messages: true };
  // Bot API shape: only a public channel carries a username.
  const publicChat = { type: "channel", title: "Files", username: "my_files_public" };

  it("rejects a channel with a public username, before any permission check", async () => {
    const calls = [];
    const ctx = makeCtx({
      fetch: telegramFetch(
        (method) => (method === "getChat" ? tgOk(publicChat) : tgOk(admin)),
        calls,
      ),
    });
    const error = await verifyChannel(createTelegram(ctx, BOT_TOKEN), bot, -1001).catch((e) => e);
    expect(error.message).toMatch(/@my_files_public.*public channel/);
    expect(error.message).toMatch(/Channel Type → Private/);
    expect(error.code).toBe("public_channel"); // resume must not swallow this
    expect(calls.map((c) => c.method)).toEqual(["getChat"]);
  });

  it("rejects collectible active_usernames too", async () => {
    const chat = { type: "channel", title: "Files", active_usernames: ["files_ton"] };
    const ctx = makeCtx({
      fetch: telegramFetch((method) => (method === "getChat" ? tgOk(chat) : tgOk(admin))),
    });
    await expect(verifyChannel(createTelegram(ctx, BOT_TOKEN), bot, -1001)).rejects.toThrow(
      /public channel/,
    );
  });

  it("accepts a private channel (no username; an invite link proves nothing)", async () => {
    const chat = { type: "channel", title: "Files", invite_link: "https://t.me/+abc123" };
    const ctx = makeCtx({
      fetch: telegramFetch((method) => (method === "getChat" ? tgOk(chat) : tgOk(admin))),
    });
    expect(await verifyChannel(createTelegram(ctx, BOT_TOKEN), bot, -1001)).toEqual({
      title: "Files",
    });
  });

  // verifyChannel is the gate flow.mjs runs after either discovery
  // path; prove both compositions, not just the gate in isolation.
  it("rejects a public channel found by marker discovery", async () => {
    const ctx = makeCtx({
      fetch: telegramFetch((method, params) => {
        if (method === "getWebhookInfo") return tgOk({ url: "" });
        if (method === "getChat") return tgOk(publicChat);
        if (method === "getChatMember") return tgOk(admin);
        if (params.allowed_updates) {
          const marker = ctx.logs.join("\n").match(/tcs-setup-[0-9a-f]+/)[0];
          return tgOk([{ ...post(), channel_post: { ...post().channel_post, text: marker } }]);
        }
        return tgOk([]);
      }),
    });
    const telegram = createTelegram(ctx, BOT_TOKEN);
    const chatId = await discoverChannel(ctx, telegram);
    await expect(verifyChannel(telegram, bot, chatId)).rejects.toThrow(/public channel/);
  });

  it("rejects a public channel entered by manual ID", async () => {
    const ctx = makeCtx({
      queues: { ask: ["-100999"] },
      fetch: telegramFetch((method) => {
        if (method === "getWebhookInfo") return tgOk({ url: "https://example.com/hook" });
        if (method === "getChat") return tgOk(publicChat);
        return tgOk(admin);
      }),
    });
    const telegram = createTelegram(ctx, BOT_TOKEN);
    const chatId = await discoverChannel(ctx, telegram); // webhook → manual entry
    expect(chatId).toBe(-100999);
    await expect(verifyChannel(telegram, bot, chatId)).rejects.toThrow(/public channel/);
  });
});

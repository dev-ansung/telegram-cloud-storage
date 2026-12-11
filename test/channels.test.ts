// Destination fixes: blank name defaults to the bot name, internal
// IDs are rejected as chat IDs, Telegram errors map by kind, and
// PATCH can rename / re-point a destination.

import { describe, expect, it } from "vitest";
import { errorResponseFor } from "../src/http/errors";
import { HttpError } from "../src/http/errors";
import { validateChatId } from "../src/pool/chat-id";
import { createChannel, getChannel, updateChannel } from "../src/pool/service";
import { TelegramError } from "../src/telegram/client";
import { TEST_BOT_ID, TEST_BOT_TOKEN, TEST_CHAT_ID, makeTestEnv } from "./test-context";

describe("validateChatId", () => {
  it("accepts a numeric Telegram channel ID and a @username", () => {
    expect(validateChatId("-1005831784371")).toBe("-1005831784371");
    expect(validateChatId("12345")).toBe("12345");
    expect(validateChatId("@some_channel")).toBe("@some_channel");
    expect(validateChatId("  -1001  ")).toBe("-1001");
  });

  it("rejects internal destination IDs with a 400 that names the problem", () => {
    for (const bad of [
      "ch_ed3f5ab3-4a1c-4ba8-bc48-d9a8fa5eb5eb",
      "bot_abc",
      "cred_abc",
      "tok_abc",
    ]) {
      let caught: unknown;
      try {
        validateChatId(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(400);
      expect((caught as HttpError).message).toContain("internal");
    }
  });

  it("rejects values that are not a Telegram chat ID", () => {
    for (const bad of ["nope", "unregistered-channel", "FileDump", ""]) {
      let caught: unknown;
      try {
        validateChatId(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(400);
    }
  });
});

describe("createChannel with a blank name", () => {
  it("uses the bot username from getMe as the destination name", async () => {
    const { ctx } = await makeTestEnv();
    const channel = await createChannel(ctx, {
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    expect(channel.name).toBe("test_bot");
    expect(channel.bot_username).toBe("test_bot");
  });

  it("treats a whitespace-only name the same way", async () => {
    const { ctx } = await makeTestEnv();
    const channel = await createChannel(ctx, {
      name: "   ",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    expect(channel.name).toBe("test_bot");
  });

  it("still 409s when the defaulted name is taken", async () => {
    const { ctx } = await makeTestEnv();
    await createChannel(ctx, { chat_id: TEST_CHAT_ID, bot_token: TEST_BOT_TOKEN });
    await expect(
      createChannel(ctx, { chat_id: TEST_CHAT_ID, bot_token: TEST_BOT_TOKEN }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("createChannel with an internal ID as chat_id", () => {
  it("rejects with 400 before any Telegram call", async () => {
    const { ctx } = await makeTestEnv();
    let calls = 0;
    const factory = ctx.telegramFactory;
    ctx.telegramFactory = (token: string) => {
      calls += 1;
      return factory(token);
    };
    await expect(
      createChannel(ctx, {
        name: "x",
        chat_id: "ch_ed3f5ab3-4a1c-4ba8-bc48-d9a8fa5eb5eb",
        bot_token: TEST_BOT_TOKEN,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toBe(0);
  });
});

describe("errorResponseFor maps TelegramError by kind", () => {
  it.each([
    ["invalid_resource", 400],
    ["authentication", 401],
    ["permission", 403],
    ["rate_limited", 429],
    ["transient", 502],
    ["permanent", 502],
  ] as const)("maps %s to %s", async (kind, status) => {
    const response = errorResponseFor(
      new TelegramError(kind, "Bad Request: chat not found, token secret-xyz"),
      "req-test",
    );
    expect(response.status).toBe(status);
    const body = (await response.json()) as {
      error: { code: string; message: string; request_id: string };
    };
    expect(body.error.request_id).toBe("req-test");
    // The upstream description and any token-like text must not leak.
    expect(body.error.message).not.toContain("secret-xyz");
    expect(body.error.message).not.toContain("Bad Request: chat not found");
  });

  it("still maps an unknown error to a generic 500", async () => {
    const response = errorResponseFor(new Error("boom"), "req-test");
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toBe("Unexpected internal error");
  });
});

describe("updateChannel rename and chat_id change", () => {
  it("renames a destination without changing its bot identity", async () => {
    const { ctx } = await makeTestEnv();
    const channel = await createChannel(ctx, {
      name: "old-name",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    const renamed = await updateChannel(ctx, channel.id, { name: "new-name" });
    expect(renamed.name).toBe("new-name");
    expect(renamed.bot_identity_id).toBe(channel.bot_identity_id);
    expect(renamed.telegram_bot_id).toBe(channel.telegram_bot_id);
    expect(renamed.current_credential_id).toBe(channel.current_credential_id);
    expect(renamed.chat_id).toBe(TEST_CHAT_ID);
  });

  it("409s when renaming onto another destination's name", async () => {
    const { ctx, mock } = await makeTestEnv();
    const secondChatId = "-1000000002";
    mock.registerChannel(secondChatId, TEST_BOT_ID);
    const first = await createChannel(ctx, {
      name: "first",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    await createChannel(ctx, {
      name: "second",
      chat_id: secondChatId,
      bot_token: TEST_BOT_TOKEN,
    });
    await expect(updateChannel(ctx, first.id, { name: "second" })).rejects.toMatchObject({
      status: 409,
    });
  });

  it("moves a destination to a new chat ID after verifying access", async () => {
    const { ctx, mock } = await makeTestEnv();
    const newChatId = "-1000000003";
    mock.registerChannel(newChatId, TEST_BOT_ID);
    const channel = await createChannel(ctx, {
      name: "mover",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    const moved = await updateChannel(ctx, channel.id, { chat_id: newChatId });
    expect(moved.chat_id).toBe(newChatId);
    expect(moved.name).toBe("mover");
  });

  it("does not save a chat ID Telegram cannot verify", async () => {
    const { ctx } = await makeTestEnv();
    const channel = await createChannel(ctx, {
      name: "stayer",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    // -1000000009 is a valid format but no channel the bot administers.
    await expect(updateChannel(ctx, channel.id, { chat_id: "-1000000009" })).rejects.toBeInstanceOf(
      TelegramError,
    );
    const after = await getChannel(ctx, channel.id);
    expect(after.chat_id).toBe(TEST_CHAT_ID);
  });

  it("rejects an internal ID as the new chat ID with 400", async () => {
    const { ctx } = await makeTestEnv();
    const channel = await createChannel(ctx, {
      name: "stayer2",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    await expect(updateChannel(ctx, channel.id, { chat_id: "ch_ed3f5ab3" })).rejects.toMatchObject({
      status: 400,
    });
    const after = await getChannel(ctx, channel.id);
    expect(after.chat_id).toBe(TEST_CHAT_ID);
  });
});

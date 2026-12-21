// TELEGRAM_PRESERVE_FILENAMES at the edges (issue #16 B, §8.9, §16):
// the flag's parsing, and the real Telegram client putting exactly
// the caller's name, MIME type, and bytes in the multipart form —
// sendDocument always, media types included, never transcoded.

import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config";
import { TelegramClient } from "../src/telegram/client";
import { utf8 } from "./test-context";

const BINARY = "application/octet-stream";

describe("TELEGRAM_PRESERVE_FILENAMES config (§16)", () => {
  it("defaults off, accepts true/false spellings, refuses a typo", () => {
    expect(parseConfig({}).telegramPreserveFilenames).toBe(false);
    expect(parseConfig({ TELEGRAM_PRESERVE_FILENAMES: "" }).telegramPreserveFilenames).toBe(false);
    for (const on of ["true", "1", " TRUE "]) {
      expect(parseConfig({ TELEGRAM_PRESERVE_FILENAMES: on }).telegramPreserveFilenames).toBe(true);
    }
    for (const off of ["false", "0"]) {
      expect(parseConfig({ TELEGRAM_PRESERVE_FILENAMES: off }).telegramPreserveFilenames).toBe(
        false,
      );
    }
    expect(() => parseConfig({ TELEGRAM_PRESERVE_FILENAMES: "yes" })).toThrow(
      'TELEGRAM_PRESERVE_FILENAMES must be "true", "false", "1", or "0"',
    );
    // The shared parser keeps the docs flag's own default and error.
    expect(parseConfig({}).apiDocsEnabled).toBe(true);
    expect(() => parseConfig({ ENABLE_API_DOCS: "yes" })).toThrow(/ENABLE_API_DOCS/);
  });
});

describe("the real client's multipart form (§8.9, §14)", () => {
  it("sendDocument always, with the caller's name, MIME, and exact bytes", async () => {
    const calls: Array<{ url: string; form: FormData }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { body: FormData }) => {
        calls.push({ url, form: init.body });
        return Response.json({
          ok: true,
          result: { message_id: calls.length, document: { file_id: "f", file_unique_id: "u" } },
        });
      }),
    );
    try {
      const client = new TelegramClient("test-token");
      // A view into a larger buffer, media type and all: still a document.
      const backing = new Uint8Array([9, 137, 80, 78, 71, 0, 255, 9]);
      await client.sendDocument("-1001", backing.subarray(1, 7), "photo.png", "image/png");
      await client.sendDocument("-1001", utf8("chunk"), "chunk_x.bin", BINARY);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toMatch(/\/sendDocument$/); // never sendPhoto/sendVideo
      expect(call.form.get("chat_id")).toBe("-1001");
    }
    const photo = calls[0]?.form.get("document") as unknown as File;
    expect(photo.name).toBe("photo.png");
    expect(photo.type).toBe("image/png");
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(
      new Uint8Array([137, 80, 78, 71, 0, 255]),
    );
    const chunk = calls[1]?.form.get("document") as unknown as File;
    expect(chunk.name).toBe("chunk_x.bin");
    expect(chunk.type).toBe(BINARY);
    expect(new Uint8Array(await chunk.arrayBuffer())).toEqual(utf8("chunk"));
  });
});

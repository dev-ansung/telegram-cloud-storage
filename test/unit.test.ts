import { describe, expect, it, vi } from "vitest";
import { signCapability, verifyCapability } from "../src/auth/signing";
import { importMasterKey, parseConfig } from "../src/config";
import { decryptCredential, encryptCredential } from "../src/crypto/envelope";
import { base64Encode, randomBytes } from "../src/crypto/utils";
import { contentDisposition, sanitizeFilename } from "../src/http/errors";
import { chunkRangeForPart, parseRange } from "../src/storage/range";
import { TelegramClient, TelegramError, classifyTelegramError } from "../src/telegram/client";

const SECRET = "test-signing-secret-0123456789abcdef";

describe("range parsing (TECHNICAL.md §9.2)", () => {
  const SIZE = 100;
  it("parses start-end, open-ended, and suffix ranges", () => {
    expect(parseRange("bytes=0-9", SIZE)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=90-", SIZE)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", SIZE)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=0-", SIZE)).toEqual({ start: 0, end: 99 });
  });
  it("clamps an end past the file size", () => {
    expect(parseRange("bytes=90-500", SIZE)).toEqual({ start: 90, end: 99 });
  });
  it("rejects malformed, multiple, and unsatisfiable ranges", () => {
    expect(parseRange("bytes=50-40", SIZE)).toBeNull();
    expect(parseRange("bytes=100-", SIZE)).toBeNull();
    expect(parseRange("bytes=0-9,20-29", SIZE)).toBeNull();
    expect(parseRange("items=0-9", SIZE)).toBeNull();
    expect(parseRange("bytes=", SIZE)).toBeNull();
    expect(parseRange("bytes=-0", SIZE)).toBeNull();
    expect(parseRange("bytes=abc-def", SIZE)).toBeNull();
  });
  it("computes chunk intersections", () => {
    // 100-byte file, 16-byte chunks: range 10-40 touches parts 0,1,2.
    expect(chunkRangeForPart({ start: 10, end: 40 }, 0, 16)).toEqual({ start: 10, end: 15 });
    expect(chunkRangeForPart({ start: 10, end: 40 }, 1, 16)).toEqual({ start: 0, end: 15 });
    expect(chunkRangeForPart({ start: 10, end: 40 }, 2, 16)).toEqual({ start: 0, end: 8 });
    expect(chunkRangeForPart({ start: 10, end: 40 }, 3, 16)).toBeNull();
  });
});

describe("signed capabilities (TECHNICAL.md §8.2, §12.3)", () => {
  it("round-trips and rejects tampering, wrong scope, and expiry", async () => {
    const token = await signCapability(
      {
        v: 1,
        sub: "upl_1",
        scope: "upload:part",
        exp: Math.floor(Date.now() / 1000) + 600,
        max_part_size: 16,
        methods: ["PUT"],
      },
      SECRET,
    );
    const verified = await verifyCapability(token, SECRET);
    expect(verified.sub).toBe("upl_1");
    expect(verified.scope).toBe("upload:part");

    // Tampered payload.
    const [payload, mac] = token.split(".");
    if (payload === undefined || mac === undefined)
      throw new Error("expected a signed capability token");
    const tampered = `${payload.slice(0, -2)}AA.${mac}`;
    await expect(verifyCapability(tampered, SECRET)).rejects.toThrow();

    // Wrong secret.
    await expect(verifyCapability(token, "other-secret")).rejects.toThrow();

    // Expired.
    const expired = await signCapability(
      {
        v: 1,
        sub: "upl_1",
        scope: "upload:part",
        exp: Math.floor(Date.now() / 1000) - 10,
        methods: ["PUT"],
      },
      SECRET,
    );
    await expect(verifyCapability(expired, SECRET)).rejects.toThrow();

    // Malformed.
    await expect(verifyCapability("not-a-token", SECRET)).rejects.toThrow();
    await expect(verifyCapability("", SECRET)).rejects.toThrow();
  });
});

describe("AES-256-GCM credential envelope (TECHNICAL.md §13)", () => {
  it("round-trips, and rejects wrong key and AAD mismatch", async () => {
    const key = await importMasterKey(base64Encode(randomBytes(32)));
    const otherKey = await importMasterKey(base64Encode(randomBytes(32)));
    const aad = "cred_1|bot_1|1";
    const encrypted = await encryptCredential("bot-token-value", aad, key, "1");
    expect(encrypted.nonce.length).toBeGreaterThan(0);
    expect(encrypted.ciphertext).not.toContain("bot-token-value");
    expect(await decryptCredential(encrypted, aad, key)).toBe("bot-token-value");

    // Fresh nonce per encryption.
    const again = await encryptCredential("bot-token-value", aad, key, "1");
    expect(again.nonce).not.toBe(encrypted.nonce);
    expect(again.ciphertext).not.toBe(encrypted.ciphertext);

    // Wrong key and wrong AAD both fail authentication.
    await expect(decryptCredential(encrypted, aad, otherKey)).rejects.toThrow();
    await expect(decryptCredential(encrypted, "cred_1|bot_1|2", key)).rejects.toThrow();
    await expect(
      decryptCredential({ ...encrypted, ciphertext: "!!!not-base64!!!" }, aad, key),
    ).rejects.toThrow();
  });

  it("rejects a master key that is not 32 bytes", async () => {
    await expect(importMasterKey(base64Encode(randomBytes(16)))).rejects.toThrow();
    await expect(importMasterKey("")).rejects.toThrow();
  });
});

describe("config validation (TECHNICAL.md §16)", () => {
  it("accepts defaults and valid overrides", () => {
    expect(parseConfig({}).chunkSize).toBe(16_777_216);
    expect(parseConfig({ CHUNK_SIZE: "1024" }).chunkSize).toBe(1024);
  });
  it("rejects invalid values", () => {
    expect(() => parseConfig({ CHUNK_SIZE: "0" })).toThrow();
    expect(() => parseConfig({ CHUNK_SIZE: "-5" })).toThrow();
    expect(() => parseConfig({ CHUNK_SIZE: "abc" })).toThrow();
    expect(() => parseConfig({ CHUNK_SIZE: "1.5" })).toThrow();
    // Chunk size must fit the hosted Bot API download limit (20 MiB).
    expect(() => parseConfig({ CHUNK_SIZE: String(21 * 1024 * 1024) })).toThrow();
    expect(() => parseConfig({ CHUNK_SIZE: "1024", MAX_FILE_SIZE: "512" })).toThrow();
    expect(() => parseConfig({ MAX_CONCURRENT_TELEGRAM_OPERATIONS: "99" })).toThrow();
  });
});

describe("Telegram error classification (TECHNICAL.md §14)", () => {
  it("classifies error codes", () => {
    expect(classifyTelegramError(429, "Too Many Requests", 5)).toBe("rate_limited");
    expect(classifyTelegramError(undefined, undefined, 3)).toBe("rate_limited");
    expect(classifyTelegramError(401, "Unauthorized")).toBe("authentication");
    expect(classifyTelegramError(403, "Forbidden")).toBe("permission");
    expect(classifyTelegramError(404, "Not Found")).toBe("invalid_resource");
    expect(classifyTelegramError(400, "Bad Request: chat not found")).toBe("invalid_resource");
    expect(classifyTelegramError(500, "Internal Server Error")).toBe("transient");
    expect(classifyTelegramError(undefined, undefined)).toBe("transient");
    expect(classifyTelegramError(418, "teapot")).toBe("permanent");
  });

  it("respects retry_after and retries transient failures, but not auth failures", async () => {
    const okBody = { ok: true, result: { id: 1, is_bot: true, first_name: "Bot" } };
    const rateLimitedBody = {
      ok: false,
      error_code: 429,
      description: "Too Many Requests",
      parameters: { retry_after: 0 },
    };
    const calls: number[] = [];
    const fetchMock = vi.fn(async () => {
      calls.push(1);
      if (calls.length === 1) {
        return new Response(JSON.stringify(rateLimitedBody), { status: 429 });
      }
      return new Response(JSON.stringify(okBody), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new TelegramClient("token", { maxRetries: 3 });
      const me = await client.getMe();
      expect(me.id).toBe(1);
      expect(calls.length).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }

    // Authentication failure: no retry.
    const authCalls: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        authCalls.push(1);
        return new Response(
          JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }),
          { status: 401 },
        );
      }),
    );
    try {
      const client = new TelegramClient("token", { maxRetries: 3 });
      await expect(client.getMe()).rejects.toBeInstanceOf(TelegramError);
      await expect(client.getMe()).rejects.toMatchObject({ kind: "authentication" });
      expect(authCalls.length).toBe(2); // one call per getMe invocation, no retries
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("filename/header sanitization", () => {
  it("strips traversal and control characters", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("a/b\\c.txt")).toBe("c.txt");
    expect(sanitizeFilename("bad\nname\r.txt")).toBe("bad_name_.txt");
    expect(sanitizeFilename("")).toBe("file");
    expect(sanitizeFilename("...")).toBe("file");
    expect(sanitizeFilename("report 2026.pdf")).toBe("report 2026.pdf");
  });
  it("builds a safe Content-Disposition", () => {
    const header = contentDisposition('a"b.txt');
    expect(header).not.toContain('a"b');
    expect(header).toContain("attachment;");
  });
  it("serves playable types inline and forces attachment on request", () => {
    expect(contentDisposition("clip.mp4", { mimeType: "video/mp4" })).toContain("inline;");
    expect(contentDisposition("song.mp3", { mimeType: "audio/mpeg" })).toContain("inline;");
    expect(contentDisposition("doc.pdf", { mimeType: "application/pdf" })).toContain("inline;");
    expect(contentDisposition("clip.mp4", { mimeType: "video/mp4", download: true })).toContain(
      "attachment;",
    );
    expect(contentDisposition("data.bin", { mimeType: "application/octet-stream" })).toContain(
      "attachment;",
    );
  });
});

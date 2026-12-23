// Private edge byte cache (§9.2): small signed/bearer downloads are
// held in the Workers Cache API keyed by file ID + ETag, served only
// after the auth + plan check. A hit skips Telegram; disposition and
// Cache-Control stay per-request; Range/HEAD/public bypass.

import { describe, expect, it } from "vitest";
import {
  BYTE_CACHE_MAX_BYTES,
  type EdgeCache,
  byteCacheKey,
  serveByteCached,
} from "../src/storage/edge-cache";
import { putParts, setupOwnership, uploadAs } from "./ownership-helpers";
import { TEST_BOT_ID, makeFakeEdgeCache, utf8 } from "./test-context";

const DATA = utf8("0123456789abcdefghijklmnopqrstuvwxyzABCD");
const TEXT = Buffer.from(DATA).toString();

async function signedPath(
  h: Awaited<ReturnType<typeof setupOwnership>>["h"],
  token: string,
  fileId: string,
): Promise<string> {
  const url = await h.call("POST", `/api/files/${fileId}/download-url`, { token });
  const signed = new URL(url.json.download_url as string);
  return signed.pathname + signed.search;
}

describe("edge byte cache (§9.2)", () => {
  it("bearer fill, then signed hit skips Telegram with per-request headers", async () => {
    const { h, alice } = await setupOwnership();
    const created = await h.call("POST", "/api/uploads", {
      token: alice.token,
      body: { filename: "cover.jpg", size: DATA.length, mime_type: "image/jpeg" },
    });
    await putParts(h, created.json.upload_url as string, created.json.upload_id as string, DATA);
    const done = await h.call("POST", `/api/uploads/${created.json.upload_id}/complete`, {
      token: alice.token,
      body: {},
    });
    const fileId = done.json.file_id as string;

    const first = await h.call("GET", `/api/files/${fileId}/content`, { token: alice.token });
    expect(first.status).toBe(200);
    expect(first.text).toBe(TEXT);
    expect(first.headers.get("cache-control")).toBeNull();
    expect(first.headers.get("content-disposition")).toContain("inline");

    // One entry, keyed by file ID + ETag — no token, no filename.
    const entries = [...h.testEnv.edgeCache.entries.entries()];
    expect(entries).toHaveLength(1);
    const [key, stored] = entries[0] as [string, Response];
    expect(key).toBe(byteCacheKey("https://storage.example.com", fileId, `"${fileId}"`));
    expect(key).not.toContain("cover");
    expect(stored.headers.get("content-disposition")).toBeNull();
    expect(stored.headers.get("cache-control")).toBe("public, max-age=86400");

    // Telegram down: a hit still serves, through the other door, with
    // that door's disposition and private cache policy.
    h.testEnv.mock.failDownload(TEST_BOT_ID, "authentication");
    const path = await signedPath(h, alice.token, fileId);
    const hit = await h.call("GET", `${path}&download=1`);
    expect(hit.status).toBe(200);
    expect(hit.text).toBe(TEXT);
    expect(hit.headers.get("content-disposition")).toContain("attachment");
    expect(hit.headers.get("cache-control")).toMatch(/^private, max-age=\d+$/);
    expect(hit.headers.get("etag")).toBe(`"${fileId}"`);

    const bearerHit = await h.call("GET", `/api/files/${fileId}/content`, {
      token: alice.token,
    });
    expect(bearerHit.status).toBe(200);
    expect(bearerHit.text).toBe(TEXT);
    expect(bearerHit.headers.get("cache-control")).toBeNull();
  });

  it("plan runs before cache: other owner and deleted file 404 on a warm entry", async () => {
    const { h, alice, bob } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "notes.txt", DATA);
    const path = await signedPath(h, alice.token, fileId);
    expect(
      (await h.call("GET", `/api/files/${fileId}/content`, { token: alice.token })).status,
    ).toBe(200);
    expect(h.testEnv.edgeCache.entries.size).toBe(1);

    const other = await h.call("GET", `/api/files/${fileId}/content`, { token: bob.token });
    expect(other.status).toBe(404);

    await h.call("DELETE", `/api/files/${fileId}`, { token: alice.token });
    expect((await h.call("GET", path)).status).toBe(404);
    expect(
      (await h.call("GET", `/api/files/${fileId}/content`, { token: alice.token })).status,
    ).toBe(404);
  });

  it("Range and HEAD bypass: neither fills nor needs the entry", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "clip.mp4", DATA);

    const range = await h.call("GET", `/api/files/${fileId}/content`, {
      token: alice.token,
      headers: { Range: "bytes=2-5" },
    });
    expect(range.status).toBe(206);
    expect(range.text).toBe("2345");
    const head = await h.call("HEAD", `/api/files/${fileId}/content`, { token: alice.token });
    expect(head.status).toBe(200);
    expect(h.testEnv.edgeCache.entries.size).toBe(0);

    expect(
      (await h.call("GET", `/api/files/${fileId}/content`, { token: alice.token })).status,
    ).toBe(200);
    expect(h.testEnv.edgeCache.entries.size).toBe(1);
  });

  it("ineligible plans return null without producing bytes", async () => {
    const cache = makeFakeEdgeCache();
    let produced = 0;
    const produce = async () => {
      produced += 1;
      return DATA;
    };
    const plan = {
      fileId: "upl_x",
      etag: '"upl_x"',
      fileSize: DATA.length,
      mimeType: "image/jpeg",
      range: null,
    };
    const args = [cache, undefined, "https://storage.example.com"] as const;
    expect(
      await serveByteCached(
        ...args,
        "GET",
        { ...plan, fileSize: BYTE_CACHE_MAX_BYTES + 1 },
        {},
        produce,
      ),
    ).toBeNull();
    expect(
      await serveByteCached(...args, "GET", { ...plan, range: { start: 0, end: 1 } }, {}, produce),
    ).toBeNull();
    expect(await serveByteCached(...args, "HEAD", plan, {}, produce)).toBeNull();
    expect(
      await serveByteCached(...args, "GET", { ...plan, cacheScope: "public" }, {}, produce),
    ).toBeNull();
    expect(await serveByteCached(cache, undefined, undefined, "GET", plan, {}, produce)).toBeNull();
    expect(produced).toBe(0);
    expect(cache.entries.size).toBe(0);
  });

  it("cache failures degrade to a miss, never a failed download", async () => {
    const broken: EdgeCache = {
      match: async () => {
        throw new Error("cache down");
      },
      put: async () => {
        throw new Error("cache down");
      },
      delete: async () => false,
    };
    const res = await serveByteCached(
      broken,
      undefined,
      "https://storage.example.com",
      "GET",
      {
        fileId: "upl_x",
        etag: '"upl_x"',
        fileSize: DATA.length,
        mimeType: "image/jpeg",
        range: null,
      },
      { "Content-Type": "image/jpeg" },
      async () => DATA,
    );
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe(TEXT);
  });
});

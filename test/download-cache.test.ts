// Private caching of signed downloads (§9.2): Cache-Control bounded
// by the capability's remaining life, If-None-Match revalidation,
// and the paths that must stay uncacheable (bearer, alias redirect).

import { describe, expect, it } from "vitest";
import { mintDownloadAlias, minted } from "./alias-helpers";
import { setupOwnership, uploadAs } from "./ownership-helpers";
import { utf8 } from "./test-context";

const DATA = utf8("0123456789abcdefghijklmnopqrstuvwxyzABCD");

function maxAge(headers: Headers): number {
  const match = /^private, max-age=(\d+)$/.exec(headers.get("cache-control") ?? "");
  expect(match, headers.get("cache-control") ?? "no Cache-Control").not.toBeNull();
  return Number(match?.[1]);
}

describe("signed download caching (§9.2)", () => {
  it("caches privately for the capability's remaining life, then 304s", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "cover.jpg", DATA);
    const url = await h.call("POST", `/api/files/${fileId}/download-url`, { token: alice.token });
    const signed = new URL(url.json.download_url as string);
    const path = signed.pathname + signed.search;
    const remaining = Math.floor((Date.parse(url.json.expires_at as string) - Date.now()) / 1000);

    const first = await h.call("GET", path);
    expect(first.status).toBe(200);
    expect(first.text).toBe(Buffer.from(DATA).toString());
    const etag = first.headers.get("etag") as string;
    expect(etag).toBe(`"${fileId}"`);
    // Remaining life, not a fresh TTL: close to, never above, expiry.
    expect(maxAge(first.headers)).toBeLessThanOrEqual(remaining);
    expect(maxAge(first.headers)).toBeGreaterThan(remaining - 5);
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(first.headers.get("referrer-policy")).toBe("no-referrer");

    // Exact, weak, list, and star validators all revalidate to 304
    // with the same cache policy and no body or length.
    for (const inm of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await h.call("GET", path, { headers: { "If-None-Match": inm } });
      expect(res.status).toBe(304);
      expect(res.text).toBe("");
      expect(res.headers.get("etag")).toBe(etag);
      expect(maxAge(res.headers)).toBeLessThanOrEqual(remaining);
      expect(res.headers.get("content-length")).toBeNull();
      expect(res.headers.get("content-disposition")).toBeNull();
    }
    const head = await h.call("HEAD", path, { headers: { "If-None-Match": etag } });
    expect(head.status).toBe(304);

    // A stale validator gets the bytes again.
    const stale = await h.call("GET", path, { headers: { "If-None-Match": '"other"' } });
    expect(stale.status).toBe(200);
    expect(stale.text).toBe(Buffer.from(DATA).toString());
  });

  it("If-None-Match wins over Range; Range alone still 206s with cache headers", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "clip.mp4", DATA);
    const url = await h.call("POST", `/api/files/${fileId}/download-url`, { token: alice.token });
    const signed = new URL(url.json.download_url as string);
    const path = signed.pathname + signed.search;
    const etag = `"${fileId}"`;

    const range = await h.call("GET", path, { headers: { Range: "bytes=2-5" } });
    expect(range.status).toBe(206);
    expect(range.text).toBe("2345");
    expect(maxAge(range.headers)).toBeGreaterThan(0);

    // Precondition order: matching If-None-Match 304s even with a
    // Range that would otherwise be unsatisfiable.
    const both = await h.call("GET", path, {
      headers: { Range: "bytes=999-", "If-None-Match": etag },
    });
    expect(both.status).toBe(304);
  });

  it("bearer content revalidates but is never cacheable; deleted files 404, not 304", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "notes.txt", DATA);
    const etag = `"${fileId}"`;

    const bearer = await h.call("GET", `/api/files/${fileId}/content`, { token: alice.token });
    expect(bearer.status).toBe(200);
    expect(bearer.headers.get("cache-control")).toBeNull();
    const revalidated = await h.call("GET", `/api/files/${fileId}/content`, {
      token: alice.token,
      headers: { "If-None-Match": etag },
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("cache-control")).toBeNull();

    // After deletion the validator must not confirm a cached copy.
    const url = await h.call("POST", `/api/files/${fileId}/download-url`, { token: alice.token });
    const signed = new URL(url.json.download_url as string);
    await h.call("DELETE", `/api/files/${fileId}`, { token: alice.token });
    const gone = await h.call("GET", signed.pathname + signed.search, {
      headers: { "If-None-Match": etag },
    });
    expect(gone.status).toBe(404);
  });

  it("alias redirect stays no-store; its signed target caches to the alias expiry", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "cover.jpg", DATA);
    const { alias, json } = minted(await mintDownloadAlias(h, alice.token, fileId));

    const resolved = await h.call("GET", `/s/${alias}`);
    expect(resolved.status).toBe(302);
    expect(resolved.headers.get("cache-control")).toBe("no-store");
    const location = resolved.headers.get("location") as string;
    const remaining = Math.floor((Date.parse(json.expires_at as string) - Date.now()) / 1000);
    const got = await h.call("GET", location);
    expect(got.status).toBe(200);
    expect(maxAge(got.headers)).toBeLessThanOrEqual(remaining);
    expect(maxAge(got.headers)).toBeGreaterThan(remaining - 5);
  });
});

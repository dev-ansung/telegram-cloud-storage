// Published custom aliases (§12.5): bytes at /s/name, public cache
// headers, Workers Cache API edge hits, Range bypass, purge bounds.

import { describe, expect, it } from "vitest";
import { GENERIC_404, mintDownloadAlias, minted, publicAnswer, revoke } from "./alias-helpers";
import { putParts, setupOwnership, uploadAs } from "./ownership-helpers";
import { utf8 } from "./test-context";

describe("published custom aliases (§12.5)", () => {
  it("serves bytes directly, caches at the edge, revalidates by ETag", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "cover.jpg", utf8("jpeg-bytes-here!"));
    minted(await mintDownloadAlias(h, alice.token, fileId, { alias: "cover-1", public: true }));

    const first = await h.call("GET", "/s/cover-1");
    expect(first.status).toBe(200);
    expect(first.text).toBe("jpeg-bytes-here!");
    expect(first.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = first.headers.get("etag") as string;
    expect(etag).toBeTruthy();
    expect(h.testEnv.edgeCache.entries.size).toBe(1);

    // Delete the file behind the cache's back: a hit still serves,
    // which is exactly the documented revocation bound.
    await h.testEnv.db
      .prepare("UPDATE files SET status = 'deleted' WHERE id = ?")
      .bind(fileId)
      .run();
    const hit = await h.call("GET", "/s/cover-1");
    expect(hit.status).toBe(200);
    expect(hit.text).toBe("jpeg-bytes-here!");

    const revalidated = await h.call("GET", "/s/cover-1", {
      headers: { "If-None-Match": etag },
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  it("Range answers 206 uncached; HEAD carries the public headers", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "clip.mp4", utf8("0123456789abcdef"));
    minted(await mintDownloadAlias(h, alice.token, fileId, { alias: "clip-1", public: true }));

    const range = await h.call("GET", "/s/clip-1", { headers: { Range: "bytes=4-7" } });
    expect(range.status).toBe(206);
    expect(range.text).toBe("4567");
    expect(range.headers.get("cache-control")).toBe("no-store");
    expect(h.testEnv.edgeCache.entries.size).toBe(0);

    const head = await h.call("HEAD", "/s/clip-1");
    expect(head.status).toBe(200);
    expect(head.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(head.headers.get("content-length")).toBe("16");
    expect(h.testEnv.edgeCache.entries.size).toBe(0);
  });

  it("revoke and delete purge this colo; the name then 404s", async () => {
    const { h, alice } = await setupOwnership();
    const one = await uploadAs(h, alice.token, "a.txt", utf8("aaa"));
    minted(await mintDownloadAlias(h, alice.token, one.fileId, { alias: "gone-1", public: true }));
    expect((await h.call("GET", "/s/gone-1")).status).toBe(200);
    expect(h.testEnv.edgeCache.entries.size).toBe(1);
    expect((await revoke(h, alice.token, "gone-1")).status).toBe(200);
    expect(h.testEnv.edgeCache.entries.size).toBe(0);
    expect(publicAnswer(await h.call("GET", "/s/gone-1"))).toEqual(GENERIC_404);

    const two = await uploadAs(h, alice.token, "b.txt", utf8("bbb"));
    minted(await mintDownloadAlias(h, alice.token, two.fileId, { alias: "gone-2", public: true }));
    expect((await h.call("GET", "/s/gone-2")).status).toBe(200);
    expect(h.testEnv.edgeCache.entries.size).toBe(1);
    expect(
      (await h.call("DELETE", `/api/files/${two.fileId}`, { token: alice.token })).status,
    ).toBe(202);
    expect(h.testEnv.edgeCache.entries.size).toBe(0);
    expect(publicAnswer(await h.call("GET", "/s/gone-2"))).toEqual(GENERIC_404);
  });

  it("scriptable published types keep the sandbox CSP", async () => {
    const { h, alice } = await setupOwnership();
    const data = utf8("<script>1</script>");
    const created = await h.call("POST", "/api/uploads", {
      token: alice.token,
      body: { filename: "page.html", size: data.length, mime_type: "text/html" },
    });
    expect(created.status).toBe(201);
    await putParts(h, created.json.upload_url as string, created.json.upload_id as string, data);
    const done = await h.call("POST", `/api/uploads/${created.json.upload_id}/complete`, {
      token: alice.token,
      body: {},
    });
    expect(done.status).toBe(200);
    const fileId = done.json.file_id as string;
    minted(await mintDownloadAlias(h, alice.token, fileId, { alias: "page-1", public: true }));
    const res = await h.call("GET", "/s/page-1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // The cached copy carries the same headers.
    const hit = await h.call("GET", "/s/page-1");
    expect(hit.headers.get("content-security-policy")).toBe("sandbox");
  });
});

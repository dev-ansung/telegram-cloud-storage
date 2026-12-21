// The fresh-agent test (TECHNICAL.md §11.4): no live token, no repo
// knowledge — read /llms.txt and /openapi.json from the Worker, then
// upload, interrupt, resume, complete, and download using only what
// they document, validating every JSON response against the schema
// the spec names for that status. If the docs teach a flow the code
// does not run, or a field appears the spec does not name, this fails.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApiToken } from "../src/auth/api-tokens";
import { documentedSchema, makeDocsHarness, schemaErrors } from "./docs-helpers";
import { makeTestChannel, utf8 } from "./test-context";

type Obj = Record<string, unknown>;

describe("a fresh agent following only the docs (§11.4)", () => {
  it("uploads, resumes, completes, downloads, and shares", async () => {
    const h = await makeDocsHarness();
    await makeTestChannel(h.test.ctx);
    const { plaintext: token } = await createApiToken(
      h.test.db,
      "agent",
      [
        "uploads:create",
        "uploads:read",
        "uploads:complete",
        "uploads:cancel",
        "files:read",
        "files:download",
        "stats:read",
        "channels:read",
      ],
      null,
      new Date().toISOString(),
    );

    // What the agent reads first.
    const llms = await h.call("GET", "/llms.txt");
    const spec = (await h.call("GET", "/openapi.json")).json as Obj;
    const paths = spec.paths as Obj;
    for (const path of [
      "/api/uploads",
      "/api/uploads/{id}",
      "/transfer/uploads/{uploadId}/{part}",
      "/api/uploads/{id}/complete",
      "/api/files/{id}/download-url",
      "/transfer/downloads/{fileId}",
    ]) {
      expect(paths[path], path).toBeTruthy();
    }
    for (const taught of [
      "POST /api/uploads",
      "/transfer/uploads/{uploadId}/{part}",
      "GET /api/uploads/{id}",
      "/api/uploads/{id}/complete",
      "/transfer/downloads/{fileId}",
    ]) {
      expect(llms.text, taught).toContain(taught);
    }
    const fits = (method: string, path: string, status: number, body: unknown) =>
      expect(
        schemaErrors(spec, documentedSchema(spec, method, path, status), body),
        `${method} ${path} ${status}`,
      ).toEqual([]);

    const me = await h.call("GET", "/api/me", { token });
    fits("GET", "/api/me", 200, me.json);

    // Create, with the documented idempotency key. Chunk size is the
    // test instance's 16 bytes — the response, not an assumption.
    const data = utf8("0123456789abcdef0123456789abcdef12345678");
    const created = await h.call("POST", "/api/uploads", {
      token,
      headers: { "Idempotency-Key": "fresh-agent-1" },
      body: { filename: "notes.txt", mime_type: "text/plain", size: data.length },
    });
    expect(created.status).toBe(201);
    fits("POST", "/api/uploads", 201, created.json);
    const uploadId = created.json.upload_id as string;
    const chunkSize = created.json.chunk_size as number;
    let uploadUrl = created.json.upload_url as string;
    expect(created.json.total_chunks).toBe(Math.ceil(data.length / chunkSize));

    // The documented URL surgery: /{part} before the query string.
    const putPart = async (part: number) => {
      const url = new URL(uploadUrl);
      const res = await h.call("PUT", `${url.pathname}/${part}${url.search}`, {
        rawBody: data.slice(part * chunkSize, (part + 1) * chunkSize),
      });
      expect(res.status, `part ${part}`).toBe(200);
      fits("PUT", "/transfer/uploads/{uploadId}/{part}", 200, res.json);
      return res;
    };

    await putPart(0);
    // Interrupted. Resume exactly as llms.txt says: status, verify the
    // accepted digest against the local chunk, send only the missing.
    const status = await h.call("GET", `/api/uploads/${uploadId}`, { token });
    fits("GET", "/api/uploads/{id}", 200, status.json);
    const accepted = status.json.accepted_parts as Array<Record<string, unknown>>;
    expect(accepted[0]?.sha256).toBe(
      createHash("sha256").update(data.slice(0, chunkSize)).digest("hex"),
    );
    expect(status.json.missing_chunks).toEqual([1, 2]);
    uploadUrl = status.json.upload_url as string;
    for (const part of status.json.missing_chunks as number[]) await putPart(part);

    const completed = await h.call("POST", `/api/uploads/${uploadId}/complete`, { token });
    expect(completed.status).toBe(200);
    fits("POST", "/api/uploads/{id}/complete", 200, completed.json);
    expect(completed.json.file_id).toBe(uploadId);
    // Idempotent, as documented.
    expect((await h.call("POST", `/api/uploads/${uploadId}/complete`, { token })).status).toBe(200);

    const info = await h.call("GET", `/api/files/${uploadId}`, { token });
    fits("GET", "/api/files/{id}", 200, info.json);
    fits("GET", "/api/files", 200, (await h.call("GET", "/api/files", { token })).json);
    fits("GET", "/api/stats", 200, (await h.call("GET", "/api/stats", { token })).json);
    fits("GET", "/api/channels", 200, (await h.call("GET", "/api/channels", { token })).json);

    // Signed download and Range, no bearer token.
    const link = await h.call("POST", `/api/files/${uploadId}/download-url`, { token });
    fits("POST", "/api/files/{id}/download-url", 200, link.json);
    const signed = new URL(link.json.download_url as string);
    const download = await h.call("GET", `${signed.pathname}${signed.search}`);
    expect(download.status).toBe(200);
    expect(download.text).toBe(new TextDecoder().decode(data));
    const ranged = await h.call("GET", `${signed.pathname}${signed.search}`, {
      headers: { Range: "bytes=16-23" },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.text).toBe("01234567");
    expect(ranged.headers.get("content-range")).toBe(`bytes 16-23/${data.length}`);

    // Short link: mint, follow the redirect by hand.
    const alias = await h.call("POST", `/api/files/${uploadId}/share-alias`, {
      token,
      body: {},
    });
    expect(alias.status).toBe(201);
    fits("POST", "/api/files/{id}/share-alias", 201, alias.json);
    const resolved = await h.call("GET", new URL(alias.json.url as string).pathname);
    expect(resolved.status).toBe(302);
    expect((await h.call("GET", resolved.headers.get("location") as string)).text).toBe(
      new TextDecoder().decode(data),
    );

    // Preflight: the same bytes again are digests, not uploads.
    const again = await h.call("POST", "/api/uploads", {
      token,
      body: { filename: "notes-copy.txt", mime_type: "text/plain", size: data.length },
    });
    const parts = [0, 1, 2].map((part) => ({
      part_number: part,
      sha256: createHash("sha256")
        .update(data.slice(part * chunkSize, (part + 1) * chunkSize))
        .digest("hex"),
    }));
    const preflight = await h.call("POST", `/api/uploads/${again.json.upload_id}/preflight`, {
      token,
      body: { parts },
    });
    expect(preflight.status).toBe(200);
    fits("POST", "/api/uploads/{id}/preflight", 200, preflight.json);
    expect(preflight.json.missing_chunks).toEqual([]);

    // Errors wear the documented envelope.
    const missing = await h.call("GET", "/api/files/upl_does_not_exist", { token });
    expect(missing.status).toBe(404);
    fits("GET", "/api/files/{id}", 404, missing.json);
  });
});

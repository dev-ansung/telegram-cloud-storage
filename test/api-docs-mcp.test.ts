// The documented MCP transport, probed against the real SDK through
// the real router (TECHNICAL.md §15, §11.4). These headers are the
// SDK's, not this codebase's, so prose alone would go stale on an SDK
// bump: the spec's own enum and status list are read back out of
// /openapi.json's object and each claim is exercised live.

import { describe, expect, it } from "vitest";
import { LLMS_TXT } from "../src/http/docs/llms";
import { openApiDocument } from "../src/http/docs/openapi";
import { makeMcpHarness } from "./mcp-helpers";

type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj =>
  typeof value === "object" && value !== null ? (value as Obj) : {};

const operation = asObject(asObject(asObject(openApiDocument().paths)["/mcp"]).post);
const responses = asObject(operation.responses);
const protocolVersion = ((operation.parameters as Obj[]) ?? []).find(
  (p) => p.name === "MCP-Protocol-Version",
);

const DUAL = "application/json, text/event-stream";
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "docs-test", version: "0.0.0" },
  },
};
const ping = { jsonrpc: "2.0", id: 2, method: "ping" };
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };

describe("MCP transport contract (§15)", () => {
  it("documents the headers and statuses the transport enforces", () => {
    expect(Object.keys(responses).sort()).toEqual([
      "200",
      "202",
      "400",
      "401",
      "405",
      "406",
      "413",
      "415",
    ]);
    // 202 is empty, so it declares no content to parse.
    expect(asObject(responses["202"]).content).toBeUndefined();
    const description = operation.description as string;
    for (const fact of [
      "Accept must list both",
      "application/json and text/event-stream",
      "406 otherwise",
      "*/* do not count",
      "415 otherwise",
      "202 with an empty body",
      "never an event stream",
    ]) {
      expect(description, fact).toContain(fact);
    }
    const llms = LLMS_TXT.replace(/\n/g, " ");
    for (const fact of [
      "Accept listing both application/json and text/event-stream",
      "406 otherwise",
      "*/* fail",
      "415 otherwise",
      "202 with an empty body",
      "MCP-Protocol-Version is optional",
    ]) {
      expect(llms, `llms.txt: ${fact}`).toContain(fact);
    }
    expect(protocolVersion?.in).toBe("header");
    expect(protocolVersion?.required).toBe(false);
    expect(asObject(protocolVersion?.schema).enum).toContain("2025-03-26");
    // OpenAPI 3.1 ignores header parameters named Accept/Content-Type;
    // declaring them would look documented and be dropped by tools.
    const names = ((operation.parameters as Obj[]) ?? []).map((p) => p.name);
    expect(names).toEqual(["MCP-Protocol-Version"]);
  });

  it("enforces dual Accept and JSON Content-Type, answers requests in JSON", async () => {
    const h = await makeMcpHarness();
    const post = (headers: Record<string, string>, body: unknown) =>
      h.call("POST", "/mcp", { token: h.admin, headers, body });

    const ok = await post({ Accept: DUAL }, initialize);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("application/json");
    expect(asObject(ok.json.result).protocolVersion).toBe("2025-03-26");
    // Order and parameters in Accept do not matter.
    expect((await post({ Accept: "text/event-stream, application/json;q=0.9" }, ping)).status).toBe(
      200,
    );

    // Missing, one type, and the wildcard curl sends by default.
    for (const accept of [undefined, "application/json", "text/event-stream", "*/*"]) {
      const res = await post(accept ? { Accept: accept } : {}, initialize);
      expect(res.status, `Accept: ${accept}`).toBe(406);
      expect(asObject(res.json.error).code).toBe(-32000);
      expect(res.text).toContain("both application/json and text/event-stream");
    }

    const wrongType = await post({ Accept: DUAL, "Content-Type": "text/plain" }, initialize);
    expect(wrongType.status).toBe(415);
    expect(
      (await post({ Accept: DUAL, "Content-Type": "application/json; charset=utf-8" }, ping))
        .status,
    ).toBe(200);
    // Auth still comes first: no token is 401, headers or not.
    expect((await h.call("POST", "/mcp", { body: initialize })).status).toBe(401);
  });

  it("answers notifications 202 empty, and checks the protocol version", async () => {
    const h = await makeMcpHarness();
    const post = (headers: Record<string, string>, body: unknown) =>
      h.call("POST", "/mcp", { token: h.admin, headers, body });

    const notification = await post({ Accept: DUAL }, initialized);
    expect(notification.status).toBe(202);
    expect(notification.text).toBe("");
    // Notifications are not exempt from the Accept rule.
    expect((await post({}, initialized)).status).toBe(406);

    // Every version the spec enumerates works; omitted works too.
    for (const version of asObject(protocolVersion?.schema).enum as string[]) {
      const res = await post({ Accept: DUAL, "MCP-Protocol-Version": version }, ping);
      expect(res.status, version).toBe(200);
    }
    expect((await post({ Accept: DUAL }, ping)).status).toBe(200);
    const unsupported = await post({ Accept: DUAL, "MCP-Protocol-Version": "1999-01-01" }, ping);
    expect(unsupported.status).toBe(400);
    expect(unsupported.text).toContain("Unsupported protocol version");
    // initialize negotiates from its body and ignores the header.
    expect(
      (await post({ Accept: DUAL, "MCP-Protocol-Version": "1999-01-01" }, initialize)).status,
    ).toBe(200);
  });
});

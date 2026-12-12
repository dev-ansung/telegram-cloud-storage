// MCP tool lifecycle tests (TECHNICAL.md §15): channel admin, signed
// URL upload/download byte flow, delete/cleanup, cancel, disable, and
// secret redaction across outputs and telemetry.

import { describe, expect, it } from "vitest";
import { initialize, makeMcpHarness, structured } from "./mcp-helpers";
import { TEST_BOT_TOKEN, TEST_BOT_TOKEN_V2, TEST_CHAT_ID, utf8 } from "./test-context";

describe("MCP tools", () => {
  it("runs channel admin + upload/download/delete lifecycle via signed URLs", async () => {
    const h = await makeMcpHarness();
    await initialize(h, h.admin);

    const createdChannel = await h.tool(h.admin, "create_channel", {
      name: "mcp-channel",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    expect(createdChannel.result.isError).toBeUndefined();
    expect(createdChannel.http.text).not.toContain(TEST_BOT_TOKEN);
    const channel = structured(createdChannel.result);
    const channelId = channel.id as string;
    const firstCredentialId = channel.current_credential_id as string;
    expect(channel.enabled).toBe(true);

    const listedChannels = await h.tool(h.admin, "list_channels");
    expect((structured(listedChannels.result).channels as unknown[]).length).toBe(1);

    const updated = await h.tool(h.admin, "update_channel", {
      channel_id: channelId,
      priority: 200,
    });
    expect(structured(updated.result).priority).toBe(200);

    const rotated = await h.tool(h.admin, "rotate_channel_credential", {
      channel_id: channelId,
      bot_token: TEST_BOT_TOKEN_V2,
    });
    expect(rotated.result.isError).toBeUndefined();
    expect(rotated.http.text).not.toContain(TEST_BOT_TOKEN_V2);
    expect(structured(rotated.result).version).toBe(2);

    // The old credential is unreferenced, so it can retire.
    const retired = await h.tool(h.admin, "retire_channel_credential", {
      channel_id: channelId,
      credential_id: firstCredentialId,
    });
    expect(retired.result.isError).toBeUndefined();
    expect(structured(retired.result).status).toBe("retired");

    // Upload: bytes move over HTTP PUT to the signed part template.
    const data = utf8("hello mcp, multi-chunk signed-url upload content here!!");
    const created = await h.tool(h.admin, "create_upload", {
      filename: "mcp-secret-name.txt",
      mime_type: "text/plain",
      size: data.length,
      idempotency_key: "mcp-test-upload-1",
    });
    expect(created.result.isError).toBeUndefined();
    const upload = structured(created.result);
    const uploadId = upload.upload_id as string;
    expect(upload.part_upload_method).toBe("PUT");
    expect(upload.total_chunks).toBe(Math.ceil(data.length / 16));
    expect(upload.missing_chunks).toEqual([0, 1, 2, 3]);
    expect(upload.instruction).toContain("one part in flight per bot");
    const template = upload.part_url_template as string;
    expect(template).toContain("{part_number}");
    const capability = new URL(upload.upload_url as string).searchParams.get("token") ?? "";
    expect(capability.length).toBeGreaterThan(0);

    // Idempotent create returns the same session.
    const again = await h.tool(h.admin, "create_upload", {
      filename: "mcp-secret-name.txt",
      mime_type: "text/plain",
      size: data.length,
      idempotency_key: "mcp-test-upload-1",
    });
    expect(structured(again.result).upload_id).toBe(uploadId);

    for (let part = 0; part < (upload.total_chunks as number); part++) {
      const url = new URL(template.replace("{part_number}", String(part)));
      const put = await h.call("PUT", url.pathname + url.search, {
        rawBody: data.slice(part * 16, Math.min(part * 16 + 16, data.length)),
      });
      expect(put.status).toBe(200);
    }

    const status = await h.tool(h.admin, "get_upload_status", { upload_id: uploadId });
    expect(structured(status.result).uploaded_chunks).toEqual([0, 1, 2, 3]);
    expect(structured(status.result).missing_chunks).toEqual([]);

    const completed = await h.tool(h.admin, "complete_upload", { upload_id: uploadId });
    expect(structured(completed.result).file_id).toBe(uploadId);
    expect(structured(completed.result).size_bytes).toBe(data.length);

    const files = await h.tool(h.admin, "list_files", { limit: 10 });
    expect((structured(files.result).files as unknown[]).length).toBe(1);
    const info = await h.tool(h.admin, "get_file_info", { file_id: uploadId });
    expect(structured(info.result).filename).toBe("mcp-secret-name.txt");

    const download = await h.tool(h.admin, "get_download_url", { file_id: uploadId });
    const downloadUrl = new URL(structured(download.result).download_url as string);
    const downloadCapability = downloadUrl.searchParams.get("token") ?? "";
    const bytes = await h.call("GET", downloadUrl.pathname + downloadUrl.search);
    expect(bytes.status).toBe(200);
    expect(bytes.text).toBe(Buffer.from(data).toString());

    const stats = await h.tool(h.admin, "get_storage_stats");
    expect(structured(stats.result)).toMatchObject({
      files: { count: 1, bytes: data.length },
      channels: { total: 1, enabled: 1 },
    });

    const deleted = await h.tool(h.admin, "delete_file", { file_id: uploadId });
    const jobId = structured(deleted.result).cleanup_job_id as string;
    expect(structured(deleted.result).status).toBe("deleting");
    const cleanup = await h.tool(h.admin, "get_cleanup_status", { cleanup_job_id: jobId });
    expect((structured(cleanup.result).items as unknown[]).length).toBe(4);

    // Cancel a second upload and disable the channel.
    const second = await h.tool(h.admin, "create_upload", {
      filename: "cancel-me.bin",
      size: 4,
    });
    const secondId = structured(second.result).upload_id as string;
    const cancelled = await h.tool(h.admin, "cancel_upload", { upload_id: secondId });
    expect(structured(cancelled.result).status).toBe("cancelled");

    const disabled = await h.tool(h.admin, "disable_channel", { channel_id: channelId });
    expect(structured(disabled.result).enabled).toBe(false);

    // Telemetry must contain no secrets, signed capabilities, filename,
    // or chat ID from any of the MCP calls above.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const rows = await h.testEnv.db
      .prepare("SELECT name, detail_json FROM telemetry_events")
      .all<{ name: string; detail_json: string }>();
    const telemetryText = JSON.stringify(rows.results ?? []);
    expect(telemetryText).toContain("tools/call create_upload");
    for (const secret of [
      h.admin,
      TEST_BOT_TOKEN,
      TEST_BOT_TOKEN_V2,
      capability,
      downloadCapability,
      "mcp-secret-name.txt",
      TEST_CHAT_ID,
    ]) {
      expect(telemetryText).not.toContain(secret);
    }
  });

  it("rejects retiring a credential through another bot's channel", async () => {
    const h = await makeMcpHarness();
    await initialize(h, h.admin);
    const otherToken = "mock-bot-token-2";
    const otherChatId = "-1000000002";
    h.testEnv.mock.registerBot(otherToken, { id: 1002, username: "other_bot" });
    h.testEnv.mock.registerChannel(otherChatId, 1002);

    const first = await h.tool(h.admin, "create_channel", {
      name: "first",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    const second = await h.tool(h.admin, "create_channel", {
      name: "second",
      chat_id: otherChatId,
      bot_token: otherToken,
    });
    const firstCredential = structured(first.result).current_credential_id as string;
    const secondChannel = structured(second.result).id as string;

    const wrong = await h.tool(h.admin, "retire_channel_credential", {
      channel_id: secondChannel,
      credential_id: firstCredential,
    });
    expect(wrong.result.isError).toBe(true);
    expect((structured(wrong.result).error as Record<string, unknown>).code).toBe(
      "bot_identity_mismatch",
    );
    expect(wrong.http.text).not.toContain(otherToken);
  });
});

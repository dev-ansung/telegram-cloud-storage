// Regenerate the README screenshots from the committed dashboard/root
// HTML with every /api/* call mocked to demo fixtures. No live instance,
// real token, or real data is involved; the origin is storage.example.com.
//
// Playwright is deliberately not a repo dependency. To run:
//   npm i --no-save playwright-core   (plus a Chromium it can launch,
//   e.g. npx playwright-core install chromium)
//   node scripts/screenshots.mjs
// CHROMIUM_PATH overrides the browser executable if needed.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(root, "docs/screenshots");
const ORIGIN = "https://storage.example.com";
const CHUNK = 16_777_216;

function pageHtml(file) {
  const src = readFileSync(resolve(root, "src/http", file), "utf8");
  return JSON.parse(src.slice(src.indexOf('"<!doctype'), src.lastIndexOf(";")));
}

const SCOPES = [
  "uploads:create",
  "uploads:read",
  "uploads:complete",
  "uploads:cancel",
  "files:read",
  "files:download",
  "files:delete",
  "channels:read",
  "channels:write",
  "channels:delete",
  "credentials:write",
  "stats:read",
];

const bots = [1, 2, 3, 4].map((n) => ({
  id: `ch_demo${n}`,
  name: `storage_bot_${n}`,
  chat_id: "-1001234567890",
  bot_identity_id: `bot_demo${n}`,
  telegram_bot_id: `700000000${n}`,
  bot_username: `storage_bot_${n}`,
  current_credential_id: `cred_demo${n}`,
  credential_configured: true,
  enabled: true,
  priority: 100,
  created_at: "2026-11-02T09:00:00Z",
  updated_at: "2026-11-02T09:00:00Z",
}));

const owners = [
  { id: "own_alex", name: "Alex" },
  { id: "own_sam", name: "Sam" },
];

// [name, mime, bytes, created, bot count, owner id — null is a system file]
// The signed-in token is Alex's, so the files page only ever gets Alex's
// rows; Sam's file and the telemetry archive exist for the dashboard.
const specs = [
  ["vacation-kyoto.mp4", "video/mp4", 183_402_112, "2026-12-14T18:24:00Z", 4, "own_alex"],
  ["design-handoff.zip", "application/zip", 312_475_648, "2026-12-13T15:20:00Z", 4, "own_sam"],
  [
    "telemetry-2026-12-12.jsonl.gz.enc",
    "application/octet-stream",
    188_416,
    "2026-12-13T00:10:00Z",
    1,
    null,
  ],
  ["photos-2026.tar", "application/x-tar", 1_241_902_080, "2026-12-12T10:08:00Z", 4, "own_alex"],
  ["backup-2026-12.zip", "application/zip", 842_731_520, "2026-12-10T03:15:00Z", 4, "own_alex"],
  ["podcast-ep12.mp3", "audio/mpeg", 48_318_464, "2026-12-08T16:42:00Z", 3, "own_alex"],
  ["dataset-export.csv", "text/csv", 23_199_744, "2026-12-01T09:31:00Z", 2, "own_alex"],
  ["annual-report.pdf", "application/pdf", 2_412_544, "2026-11-27T11:05:00Z", 1, "own_alex"],
];

const files = specs.map(
  ([filename, mime_type, size_bytes, created_at, bot_count, owner_id], i) => ({
    file_id: `upl_demo${i + 1}`,
    filename,
    mime_type,
    size_bytes,
    chunk_size: CHUNK,
    chunk_count: Math.ceil(size_bytes / CHUNK),
    status: "active",
    created_at,
    deleted_at: null,
    owner_id,
    owner_name: owners.find((o) => o.id === owner_id)?.name ?? null,
    bot_count,
    bot_name: bot_count === 1 ? "storage_bot_2" : null,
    cleanup: null,
  }),
);

function metadata(file) {
  const chunks = Array.from({ length: file.chunk_count }, (_, p) => {
    const bot = bots[p % bots.length];
    return {
      part_number: p,
      size_bytes: Math.min(CHUNK, file.size_bytes - p * CHUNK),
      sha256: createHash("sha256").update(`${file.filename}:${p}`).digest("hex"),
      bot_name: bot.name,
      bot_username: bot.bot_username,
      credential_version: 1,
      telegram_message_id: 4200 + p * 7,
      physical_chunk_id: `phys_demo${p}`,
      physical_status: "live",
      live_references: p === 2 || p === 7 ? 2 : 1,
      created_at: file.created_at,
    };
  });
  const manifest = chunks.map((c) => `${c.part_number}:${c.sha256}:${c.size_bytes}`).join("\n");
  return {
    ...file,
    manifest_hash: createHash("sha256").update(`${manifest}\n`).digest("hex"),
    uploaded_by:
      file.owner_id === "own_sam"
        ? { token_id: "tok_sam", token_name: "sam-laptop" }
        : file.owner_id
          ? { token_id: "tok_admin", token_name: "admin" }
          : null,
    chunks,
  };
}

const tokens = [
  {
    id: "tok_admin",
    name: "admin",
    scopes: SCOPES,
    token_suffix: "k7m9",
    last_used_at: "2026-12-14T18:24:00Z",
  },
  {
    id: "tok_mcp",
    name: "mcp-agent",
    token_suffix: "x2p8",
    scopes: SCOPES.slice(0, 7),
    last_used_at: "2026-12-13T15:02:00Z",
  },
  {
    id: "tok_phone",
    name: "phone",
    token_suffix: "a1b2",
    scopes: [...SCOPES.slice(0, 6)],
    last_used_at: "2026-12-12T10:08:00Z",
  },
  {
    id: "tok_sam",
    name: "sam-laptop",
    token_suffix: "q4r6",
    scopes: SCOPES.slice(0, 7),
    last_used_at: "2026-12-13T15:20:00Z",
    owner_id: "own_sam",
  },
].map((t) => ({
  owner_id: "own_alex",
  ...t,
  owner_name: owners.find((o) => o.id === (t.owner_id ?? "own_alex"))?.name ?? null,
  created_at: "2026-11-02T09:05:00Z",
  expires_at: null,
}));

function apiBody(path, url) {
  if (path === "/api/me") {
    return {
      id: "tok_admin",
      name: "admin",
      scopes: SCOPES,
      owner_id: "own_alex",
      owner_name: "Alex",
    };
  }
  if (path === "/api/stats") {
    return {
      files: { count: files.length, bytes: files.reduce((s, f) => s + f.size_bytes, 0) },
      channels: { total: 4, enabled: 4 },
      cleanup_jobs_queued: 0,
      cleanup_jobs_retry_wait: 0,
    };
  }
  if (path === "/api/channels") return { channels: bots };
  if (path.endsWith("/health")) {
    const bot = bots.find((b) => path.includes(b.id)) ?? bots[0];
    return {
      channel_id: bot.id,
      channel_name: bot.name,
      bot_username: bot.bot_username,
      telegram_bot_id: bot.telegram_bot_id,
      reachable: true,
      last_checked_at: "2026-12-14T18:30:00Z",
    };
  }
  if (path === "/api/tokens") return { tokens, owners };
  if (path === "/api/files") {
    return { files: files.filter((f) => f.owner_id === "own_alex"), next_cursor: null };
  }
  if (path === "/api/admin/files") {
    const owner = url?.searchParams.get("owner_id");
    const shown = !owner
      ? files
      : files.filter((f) => (owner === "system" ? f.owner_id === null : f.owner_id === owner));
    return { files: shown, page: 1, page_size: 25, total: shown.length, total_pages: 1 };
  }
  if (path.endsWith("/metadata")) {
    return metadata(files.find((f) => path.includes(f.file_id)) ?? files[0]);
  }
  return {};
}

async function openPage(browser, path, html, tab) {
  const page = await browser.newPage();
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      await route.fulfill({ json: apiBody(url.pathname, url) });
    } else {
      await route.fulfill({ contentType: "text/html", body: html });
    }
  });
  await page.addInitScript(
    ([t]) => {
      localStorage.setItem("tcs_admin_token", "tcs_demo_token_not_real_0000");
      if (t) localStorage.setItem("tcs_admin_tab", t);
    },
    [tab],
  );
  await page.goto(`${ORIGIN}${path}`);
  await page.waitForTimeout(700);
  return page;
}

mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--no-sandbox", "--force-color-profile=srgb"],
});
const context = await browser.newContext({
  viewport: { width: 1280, height: 1080 },
  deviceScaleFactor: 2,
  timezoneId: "America/Los_Angeles",
  locale: "en-US",
});
// Clip to the element that earns the space, then bake in a thin border
// and rounded corners. The UI is light blue on its own background, so
// it reads as one card in GitHub light and dark mode alike — no dark
// frame, and no dark screenshot of a product that has no dark mode.
async function shot(page, name, clip) {
  const png = await page.screenshot({ clip });
  const frame = await context.newPage();
  await frame.setViewportSize({ width: clip.width + 4, height: clip.height + 4 });
  await frame.setContent(`<style>*{margin:0}body{background:transparent}
    #f{display:inline-block;border:1px solid #c9dcea;border-radius:18px;overflow:hidden}
    img{display:block;width:${clip.width}px}</style>
    <div id="f"><img src="data:image/png;base64,${png.toString("base64")}"></div>`);
  await frame.locator("#f").screenshot({ path: resolve(outDir, name), omitBackground: true });
  await frame.close();
}

const rootPage = await openPage(context, "/", pageHtml("root-html.ts"));
await rootPage.getByText("vacation-kyoto.mp4").waitFor();
// The whole files page: header, drop zone, and every demo file.
const pageBox = await rootPage.locator("#root > div").boundingBox();
await shot(rootPage, "files.png", {
  x: Math.round(pageBox.x),
  y: 0,
  width: Math.round(pageBox.width),
  height: Math.round(pageBox.y + pageBox.height),
});

const download = await openPage(context, "/dashboard", pageHtml("admin-html.ts"), "download");
await download.getByText("vacation-kyoto.mp4").first().waitFor();
await download.getByRole("button", { name: "Details" }).first().click();
await download.getByText(/Manifest hash/).waitFor();
await download.waitForTimeout(600);
await download.evaluate(() => document.activeElement?.blur());
const sheetBox = await download.locator('[data-slot="sheet-content"]').boundingBox();
await shot(download, "file-details.png", {
  x: Math.round(sheetBox.x),
  y: 0,
  width: Math.round(sheetBox.width),
  // Enough for the metadata and the first chunks; the rest is more rows.
  height: 748,
});

await browser.close();
console.log(`screenshots in ${outDir}`);

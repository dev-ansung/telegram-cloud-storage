// Worker-served admin UI (GET / and GET /admin).
// A single self-contained HTML page, embedded as a template literal so
// it bundles with the Worker and needs no external assets. The page is
// unauthenticated HTML; the admin API token is entered by the operator
// in the page, stored only in localStorage on this origin, and sent
// only as an Authorization Bearer header to same-origin /api/* calls.
// No real token, bot token, or channel ID is embedded here.

export const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Telegram Cloud Storage — Admin</title>
<style>
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #f4f6f8; color: #1a202c; }
.wrap { max-width: 980px; margin: 0 auto; padding: 16px; }
header h1 { font-size: 22px; margin: 8px 0 4px; }
header p { color: #4a5568; margin: 0 0 12px; }
.card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; margin-bottom: 12px; }
.conn input[type=password], .conn input[type=text] { flex: 1; min-width: 0; padding: 9px 10px; border: 1px solid #cbd5e0; border-radius: 8px; font-size: 14px; }
.conn { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.conn label { font-weight: 600; }
.muted { color: #4a5568; font-size: 13px; }
.err { background: #fff5f5; border: 1px solid #feb2b2; color: #9b2c2c; border-radius: 8px; padding: 10px; margin-top: 10px; white-space: pre-wrap; word-break: break-word; }
.ok { color: #276749; }
button { background: #2b6cb0; color: #fff; border: 0; border-radius: 8px; padding: 9px 14px; font-size: 14px; cursor: pointer; }
button.secondary { background: #e2e8f0; color: #1a202c; }
button.quiet { background: transparent; color: #718096; text-decoration: underline; padding: 9px 6px; }
button.danger { background: #c53030; }
button:disabled { opacity: .5; cursor: default; }
.tabs { position: sticky; top: 0; background: #f4f6f8; padding: 8px 0; display: flex; gap: 6px; overflow-x: auto; z-index: 5; }
.tabs button { background: #e2e8f0; color: #1a202c; white-space: nowrap; }
.tabs button.active { background: #2b6cb0; color: #fff; }
.panel { display: none; }
.panel.active { display: block; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.stat { background: #edf2f7; border-radius: 8px; padding: 10px; }
.stat b { font-size: 20px; display: block; }
.stat span { color: #4a5568; font-size: 13px; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid #edf2f7; vertical-align: top; word-break: break-word; }
input, select, textarea { padding: 8px 10px; border: 1px solid #cbd5e0; border-radius: 8px; font-size: 14px; width: 100%; }
label { display: block; font-weight: 600; margin: 10px 0 4px; font-size: 14px; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 10px; }
progress { width: 100%; height: 14px; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; background: #c6f6d5; color: #276749; }
.badge.down { background: #fed7d7; color: #9b2c2c; }
.badge.na { background: #e2e8f0; color: #4a5568; }
pre { background: #1a202c; color: #e2e8f0; padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 12px; }
code { background: #edf2f7; padding: 1px 5px; border-radius: 4px; }
.drop { border: 2px dashed #a0aec0; border-radius: 10px; padding: 22px; text-align: center; color: #4a5568; margin-top: 10px; }
.overlay { position: fixed; inset: 0; background: rgba(0,0,0,.75); display: none; align-items: center; justify-content: center; z-index: 50; padding: 16px; }
.overlay.open { display: flex; }
.player-card { background: #fff; border-radius: 10px; padding: 14px; max-width: 900px; width: 100%; max-height: 92vh; overflow-y: auto; }
.player-card h3 { margin: 0; word-break: break-word; }
.player-card video, .player-card audio { width: 100%; display: block; margin-top: 10px; }
.player-card video { max-height: 68vh; background: #000; border-radius: 8px; }
</style>
</head>
<body>
<div class="wrap">
<header>
<h1>Telegram Cloud Storage — Admin</h1>
<p>Worker-served dashboard at <span id="origin"></span>. Live only — every number and list comes from this Worker&apos;s API. No mock data.</p>
</header>

<div class="card">
<div class="conn">
<label for="token">Admin API token</label>
<input type="password" id="token" placeholder="tcs_…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
<button id="connectBtn">Connect</button>
<button id="disconnectBtn" class="secondary" style="display:none">Disconnect</button>
<span id="connStatus" class="muted">Not connected.</span>
</div>
<p class="muted">The token is saved only in this browser on this origin (localStorage). It is sent only as a Bearer header to this host. Disconnect removes it.</p>
<div id="connErr" class="err" style="display:none"></div>
</div>

<nav class="tabs" id="tabs" aria-label="Use cases">
<button data-tab="overview" class="active">Overview</button>
<button data-tab="upload">Upload</button>
<button data-tab="download">Download</button>
<button data-tab="api">API</button>
<button data-tab="mcp">MCP</button>
<button data-tab="settings">Settings</button>
</nav>

<section id="tab-overview" class="panel active">
<div class="card">
<h2>Overview</h2>
<div class="row"><button id="refreshBtn">Refresh</button><span id="overviewStatus" class="muted">Connect above to load live stats.</span></div>
<div class="grid" id="statsGrid" style="margin-top:12px"></div>
<div id="overviewErr" class="err" style="display:none"></div>
</div>
<div class="card">
<h2>Status</h2>
<p class="muted">Phase 1 is live on this Worker. MCP is Phase 3 and not live yet (the endpoint returns 501). Session-level failover is Phase 2. This service is not production-ready yet — see the repo README for the release gates.</p>
<p class="muted">Chunk size: 16 MiB (16,777,216 bytes). Files are split into 16 MiB parts, uploaded to Telegram bots/channels, and reassembled server-side on download.</p>
</div>
</section>

<section id="tab-upload" class="panel">
<div class="card">
<h2>Upload a file</h2>
<p class="muted">Chunked into Telegram via the pool. Parts are 16 MiB, sent with a signed transfer URL, and the upload is completed server-side.</p>
<label for="upFile">File</label>
<input type="file" id="upFile">
<div class="drop" id="dropZone">Or drop a file here</div>
<label for="upChannel">Bot (optional — leave blank for automatic placement)</label>
<select id="upChannel"><option value="">Automatic placement</option></select>
<label><input type="checkbox" id="upFailover" style="width:auto"> Allow failover to another bot if the pinned one fails</label>
<div class="row"><button id="startUploadBtn">Start upload</button><button id="cancelUploadBtn" class="secondary" disabled>Cancel</button></div>
<progress id="upProgress" value="0" max="100" style="display:none"></progress>
<p id="upStatus" class="muted"></p>
<div id="upErr" class="err" style="display:none"></div>
</div>
<div class="card">
<h2>Look up an upload session</h2>
<label for="lookupId">Upload ID</label>
<input type="text" id="lookupId" placeholder="upl_…" autocomplete="off">
<div class="row"><button id="lookupBtn" class="secondary">Look up</button><button id="completeBtn" class="secondary">Complete</button></div>
<pre id="lookupOut" style="display:none"></pre>
<div id="lookupErr" class="err" style="display:none"></div>
</div>
</section>

<section id="tab-download" class="panel">
<div class="card">
<h2>Download</h2>
<p class="muted">Browse files, watch a video or listen to audio in the browser, get a signed link, or delete a file (logical delete immediately; Telegram cleanup runs as a background job).</p>
<div class="row"><button id="filesRefreshBtn">Refresh files</button><input type="text" id="fileSearch" placeholder="Filter by filename…" style="flex:1; min-width:160px"></div>
<div id="filesErr" class="err" style="display:none"></div>
<table><thead><tr><th>Filename</th><th>Size</th><th>Chunks</th><th>Created</th><th></th></tr></thead><tbody id="filesBody"></tbody></table>
<div class="row"><button id="filesNextBtn" class="secondary" style="display:none">Next page</button></div>
</div>
</section>

<div id="playerOverlay" class="overlay" role="dialog" aria-modal="true" aria-labelledby="playerTitle">
<div class="player-card">
<div class="row" style="justify-content:space-between; margin-top:0"><h3 id="playerTitle"></h3><button id="playerCloseBtn" class="secondary">Close</button></div>
<p class="muted">Playing from a short-lived signed link. If the link expires, get a fresh one below.</p>
<video id="playerVideo" controls autoplay preload="metadata" style="display:none"></video>
<audio id="playerAudio" controls autoplay preload="metadata" style="display:none"></audio>
<div id="playerErr" class="err" style="display:none"></div>
<div class="row"><button id="playerFreshBtn" class="secondary" style="display:none">Get a fresh link</button></div>
</div>
</div>

<section id="tab-api" class="panel">
<div class="card">
<h2>API contract</h2>
<p class="muted">Management endpoints need a scoped bearer token (<code>Authorization: Bearer &lt;token&gt;</code>). Transfer endpoints use a short-lived signed capability in the URL. Errors use the <code>{error: {code, message, request_id}}</code> envelope.</p>
<table>
<thead><tr><th>Method</th><th>Endpoint</th><th>Purpose</th></tr></thead>
<tbody>
<tr><td>GET</td><td>/healthz</td><td>Health check, no auth</td></tr>
<tr><td>GET</td><td>/ , /admin</td><td>This dashboard (HTML, no auth)</td></tr>
<tr><td>POST</td><td>/api/uploads</td><td>Create an upload session (uploads:create)</td></tr>
<tr><td>GET</td><td>/api/uploads/:id</td><td>Upload status, accepted/missing parts (uploads:read)</td></tr>
<tr><td>POST</td><td>/api/uploads/:id/complete</td><td>Complete an upload (uploads:complete)</td></tr>
<tr><td>DELETE</td><td>/api/uploads/:id</td><td>Cancel an upload (uploads:cancel)</td></tr>
<tr><td>PUT</td><td>/transfer/uploads/:uploadId/:part?token=…</td><td>Upload one 16 MiB part (signed capability)</td></tr>
<tr><td>GET</td><td>/api/files</td><td>Cursor-paginated file list (files:read)</td></tr>
<tr><td>GET</td><td>/api/files/:id</td><td>File metadata (files:read)</td></tr>
<tr><td>GET, HEAD</td><td>/api/files/:id/content</td><td>Authenticated file content, Range supported (files:read)</td></tr>
<tr><td>POST</td><td>/api/files/:id/download-url</td><td>Short-lived signed download URL (files:download)</td></tr>
<tr><td>GET, HEAD</td><td>/transfer/downloads/:fileId?token=…</td><td>Signed content access (capability). Playable types (video, audio, image, PDF, text) are served inline so a signed link plays in the browser; <code>?download=1</code> forces a download instead.</td></tr>
<tr><td>DELETE</td><td>/api/files/:id</td><td>Logical delete, creates a cleanup job (files:delete)</td></tr>
<tr><td>GET</td><td>/api/cleanup-jobs/:id</td><td>Cleanup job status (files:read)</td></tr>
<tr><td>GET</td><td>/api/stats</td><td>Storage and pool statistics (stats:read)</td></tr>
<tr><td>GET</td><td>/api/channels</td><td>List destinations (channels:read)</td></tr>
<tr><td>POST</td><td>/api/channels</td><td>Add a destination + bot credential (channels:write)</td></tr>
<tr><td>GET</td><td>/api/channels/:id</td><td>One destination (channels:read)</td></tr>
<tr><td>GET</td><td>/api/channels/:id/health</td><td>Per-bot health: getMe + getChat right now (channels:read)</td></tr>
<tr><td>PATCH</td><td>/api/channels/:id</td><td>Update name, chat ID, priority / enabled (channels:write)</td></tr>
<tr><td>DELETE</td><td>/api/channels/:id</td><td>Disable a destination (channels:delete)</td></tr>
<tr><td>POST</td><td>/api/channels/:id/credentials</td><td>Rotate a bot credential (credentials:write)</td></tr>
<tr><td>POST</td><td>/api/channels/:id/credentials/:credentialId/retire</td><td>Retire a credential version (credentials:write)</td></tr>
</tbody>
</table>
</div>
</section>

<section id="tab-mcp" class="panel">
<div class="card">
<h2>MCP</h2>
<p><span class="badge na">Phase 3 — not live yet</span></p>
<p class="muted">The MCP endpoint currently returns 501. When Phase 3 lands, it will be Streamable HTTP at <code id="mcpUrl"></code> with a scoped bearer token. MCP tools never carry file bytes — clients move bytes through signed transfer URLs.</p>
<p><strong>File and transfer tools (10):</strong> create_upload, get_upload_status, complete_upload, cancel_upload, list_files, get_file_info, get_download_url, delete_file, get_cleanup_status, get_storage_stats.</p>
<p><strong>Pool administration tools (6):</strong> list_channels, create_channel, update_channel, rotate_channel_credential, retire_channel_credential, disable_channel.</p>
<pre id="mcpExample"></pre>
</div>
</section>

<section id="tab-settings" class="panel">
<div class="card">
<h2>Bots</h2>
<p class="muted">Each bot posts to one private channel. Connect above to manage them.</p>
<div class="row"><button id="addBotBtn">Add bot</button><button id="channelsRefreshBtn" class="secondary">Refresh</button><span id="poolStatus" class="muted"></span></div>
<div id="channelsErr" class="err" style="display:none"></div>
<table><thead><tr><th>Bot</th><th>Channel</th><th>Enabled</th><th>Priority</th><th>Health</th><th></th></tr></thead><tbody id="channelsBody"></tbody></table>
<p class="muted">Refresh re-loads the pool and stats, and checks every bot's health (getMe + getChat) — the result shows in each row's Health column.</p>
</div>
<div class="card" id="addCard" style="display:none">
<h2>Add bot</h2>
<label for="chName">Bot name</label>
<input type="text" id="chName" placeholder="an_muse2_bot" autocomplete="off">
<p class="muted">Leave blank to use the bot's name.</p>
<label for="chChatId">Channel ID</label>
<input type="text" id="chChatId" placeholder="-1005831784371" autocomplete="off">
<p class="muted">The Telegram channel ID — a number like -100…. The ch_… value in the list is this Worker's internal ID, not the channel ID: do not paste it here.</p>
<label for="chBotToken">Bot token</label>
<input type="password" id="chBotToken" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
<label for="chPriority">Priority (1–1000, default 100)</label>
<input type="text" id="chPriority" value="100" autocomplete="off">
<div class="row"><button id="addChannelBtn">Add bot</button><button id="cancelAddBtn" class="secondary">Cancel</button></div>
<div id="addChannelErr" class="err" style="display:none"></div>
<p class="muted">The Worker verifies the token with getMe and proves channel access with getChat before adding the bot. Bot tokens are never displayed after entry.</p>
</div>
<div class="card" id="editCard" style="display:none">
<h2>Edit bot</h2>
<input type="hidden" id="edId">
<label for="edName">Bot name</label>
<input type="text" id="edName" autocomplete="off">
<label for="edChatId">Channel ID</label>
<input type="text" id="edChatId" autocomplete="off">
<p class="muted">Changing the channel ID is verified with getChat before it is saved. The ch_… value in the list is the Worker's internal ID, not the channel ID.</p>
<label for="edPriority">Priority (1–1000)</label>
<input type="text" id="edPriority" autocomplete="off">
<label><input type="checkbox" id="edEnabled" style="width:auto"> Enabled</label>
<label for="edToken">New bot token (optional — rotates the credential for this bot)</label>
<input type="password" id="edToken" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
<div class="row"><button id="saveEditBtn">Save changes</button><button id="cancelEditBtn" class="secondary">Cancel</button></div>
<div id="editErr" class="err" style="display:none"></div>
</div>
<div class="card">
<h2>Load balancing</h2>
<p class="muted">Placement weights come from bot priority: weight = priority ÷ total priority. Per-bot files / chunks / bytes, hash candidate order, and failover events are not exposed by the API, so they are shown as not available instead of invented.</p>
<div id="lbOut"></div>
</div>
<div class="card">
<h2>Cleanup job lookup</h2>
<label for="jobId">Cleanup job ID</label>
<input type="text" id="jobId" placeholder="job_…" autocomplete="off">
<div class="row"><button id="jobLookupBtn" class="secondary">Look up</button></div>
<pre id="jobOut" style="display:none"></pre>
<div id="jobErr" class="err" style="display:none"></div>
</div>
</section>
</div>

<script>
(function () {
  var TOKEN_KEY = "tcs_admin_token";
  var TAB_KEY = "tcs_admin_tab";
  var CHUNK = 16777216;
  var token = "";
  var channels = [];
  var healthResults = {};
  var filesCursor = null;
  var filesCache = [];
  var playerFile = null;
  var playerKind = null;
  var uploadAbort = null;
  var currentUploadId = null;

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function fmtBytes(n) {
    if (n == null || isNaN(n)) return "-";
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KiB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MiB";
    return (n / 1073741824).toFixed(2) + " GiB";
  }
  function fmtTime(s) { try { return new Date(s).toLocaleString(); } catch (e) { return s || "-"; } }
  // The API returns absolute URLs (https://storage.ansung.dev/transfer/…).
  // Never prepend the origin to one — that produced
  // "https://storage.ansung.devhttps://storage.ansung.dev/…" links.
  function absUrl(u) { return /^https?:\/\//i.test(u) ? u : window.location.origin + u; }

  // Token paste robustness: pastes from chat can carry smart punctuation,
  // fullwidth characters, zero-width marks, line wraps, quotes, or a
  // "Bearer " prefix, and fetch rejects non-Latin-1 header values.
  function cleanToken(raw) {
    if (!raw) return "";
    var s = String(raw).normalize("NFKC");
    s = s.replace(/[\\u200B-\\u200D\\uFEFF\\u00AD]/g, "");
    s = s.replace(/[\\u2010-\\u2015\\u2212\\uFE58\\uFE63\\uFF0D]/g, "-");
    var m = s.match(/(?:Bearer\\s+)?(tcs_[A-Za-z0-9_-]+)/);
    if (m) return m[1];
    s = s.replace(/\\s+/g, "").replace(/["'\`]/g, "");
    s = s.replace(/[^\\x20-\\x7E]/g, "");
    return s;
  }
  function cleanBotToken(raw) {
    if (!raw) return "";
    var s = String(raw).normalize("NFKC");
    s = s.replace(/[\\u200B-\\u200D\\uFEFF\\u00AD]/g, "");
    s = s.replace(/[\\u2010-\\u2015\\u2212\\uFE58\\uFE63\\uFF0D]/g, "-");
    var m = s.match(/(\\d+:[A-Za-z0-9_-]+)/);
    if (m) return m[1];
    s = s.replace(/\\s+/g, "").replace(/["'\`]/g, "");
    return s.replace(/[^\\x20-\\x7E]/g, "");
  }

  function showErr(id, err) {
    var n = el(id);
    if (!n) return;
    if (!err) { n.style.display = "none"; n.textContent = ""; return; }
    n.style.display = "block";
    n.textContent = err;
  }
  function apiErrorText(status, body) {
    var code = "";
    var msg = "";
    try {
      var parsed = JSON.parse(body || "{}");
      if (parsed && parsed.error) { code = parsed.error.code || ""; msg = parsed.error.message || ""; }
    } catch (e) { msg = body || ""; }
    return "HTTP " + status + (code ? " (" + code + ")" : "") + (msg ? ": " + msg : "");
  }

  async function api(path, options) {
    var opts = options || {};
    var headers = { "Authorization": "Bearer " + cleanToken(token) };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    var res = await fetch(path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal
    });
    var text = await res.text();
    if (!res.ok) throw new Error(apiErrorText(res.status, text));
    if (!text) return {};
    try { return JSON.parse(text); } catch (e) { return { _raw: text }; }
  }

  function setConnected(connected, note) {
    el("disconnectBtn").style.display = connected ? "" : "none";
    el("connStatus").textContent = note || (connected ? "Connected." : "Not connected.");
    el("connStatus").className = connected ? "ok" : "muted";
  }

  async function connect() {
    var raw = el("token").value;
    var cleaned = cleanToken(raw);
    showErr("connErr", null);
    if (!cleaned) {
      showErr("connErr", "No usable token in that paste. Paste the admin API token (it starts with tcs_).");
      return;
    }
    token = cleaned;
    el("token").value = cleaned;
    try {
      await api("/api/stats");
    } catch (e) {
      if (String(e && e.message || e).indexOf("401") !== -1 || String(e && e.message || e).indexOf("403") !== -1) {
        token = "";
        try { localStorage.removeItem(TOKEN_KEY); } catch (err) {}
        showErr("connErr", "Token rejected by the server (401/403). Check the token and try again.");
        setConnected(false, "Not connected.");
        return;
      }
      showErr("connErr", "Network error reaching this Worker: " + (e && e.message ? e.message : e));
      setConnected(false, "Not connected.");
      return;
    }
    try { localStorage.setItem(TOKEN_KEY, token); } catch (err) {}
    setConnected(true, "Connected to " + window.location.host + ".");
    await refreshAll();
  }

  function disconnect() {
    token = "";
    el("token").value = "";
    try { localStorage.removeItem(TOKEN_KEY); } catch (err) {}
    setConnected(false, "Not connected.");
    el("statsGrid").innerHTML = "";
    el("channelsBody").innerHTML = "";
    el("filesBody").innerHTML = "";
    el("lbOut").innerHTML = "";
    el("overviewStatus").textContent = "Connect above to load live stats.";
  }

  async function loadStats() {
    if (!token) return;
    showErr("overviewErr", null);
    try {
      var s = await api("/api/stats");
      var grid = el("statsGrid");
      grid.innerHTML = ""
        + '<div class="stat"><b>' + esc(s.files.count) + '</b><span>Files</span></div>'
        + '<div class="stat"><b>' + esc(fmtBytes(s.files.bytes)) + '</b><span>Stored bytes</span></div>'
        + '<div class="stat"><b>' + esc(s.channels.enabled) + " / " + esc(s.channels.total) + '</b><span>Channels enabled / total</span></div>'
        + '<div class="stat"><b>' + esc(s.cleanup_jobs_queued) + '</b><span>Cleanup jobs queued</span></div>'
        + '<div class="stat"><b>' + esc(s.cleanup_jobs_retry_wait) + '</b><span>Cleanup jobs retry-wait</span></div>';
      el("overviewStatus").textContent = "Live stats loaded.";
    } catch (e) {
      showErr("overviewErr", String(e && e.message ? e.message : e));
    }
  }

  function channelOptions() {
    var up = el("upChannel");
    var keepUp = up.value;
    up.innerHTML = '<option value="">Automatic placement</option>';
    channels.forEach(function (c) {
      var label = c.name + " (@" + (c.bot_username || "?") + ")";
      var o1 = document.createElement("option");
      o1.value = c.id; o1.textContent = label; up.appendChild(o1);
    });
    if (keepUp) up.value = keepUp;
  }

  async function loadChannels() {
    if (!token) return;
    showErr("channelsErr", null);
    try {
      var res = await api("/api/channels");
      channels = res.channels || [];
      channelOptions();
      renderLb();
      var body = el("channelsBody");
      body.innerHTML = "";
      if (!channels.length) {
        body.innerHTML = '<tr><td colspan="6" class="muted">No bots yet. Use Add bot above.</td></tr>';
        return;
      }
      channels.forEach(function (c) {
        var h = healthResults[c.id];
        var healthCell = '<span class="badge na" data-health="' + esc(c.id) + '">Not checked</span>';
        if (h && h.failed) {
          healthCell = '<span class="badge down" data-health="' + esc(c.id) + '"'
            + ' title="' + esc(h.error || "") + '">Check failed</span>';
        } else if (h) {
          healthCell = '<span class="badge ' + (h.reachable ? "" : "down") + '" data-health="' + esc(c.id) + '"'
            + ' title="Last checked ' + esc(fmtTime(h.last_checked_at)) + (h.error ? " — " + esc(h.error) : "") + '">'
            + (h.reachable ? "Reachable" : "Unreachable") + "</span>";
        }
        var tr = document.createElement("tr");
        tr.innerHTML = "<td><b>" + esc(c.name) + "</b><br><span class='muted'>@" + esc(c.bot_username || "?") + "</span></td>"
          + "<td>" + esc(c.chat_id || "") + "</td>"
          + "<td>" + (c.enabled ? "Yes" : "No") + "</td>"
          + "<td>" + esc(c.priority) + "</td>"
          + "<td>" + healthCell + "</td>"
          + "<td></td>";
        var cell = tr.lastChild;
        var editBtn = document.createElement("button");
        editBtn.className = "secondary"; editBtn.textContent = "Edit bot";
        editBtn.onclick = function () { openEdit(c); };
        var toggleBtn = document.createElement("button");
        toggleBtn.className = "quiet"; toggleBtn.textContent = c.enabled ? "Disable" : "Enable";
        toggleBtn.onclick = function () { toggleChannel(c, !c.enabled); };
        cell.appendChild(editBtn); cell.appendChild(document.createTextNode(" "));
        cell.appendChild(toggleBtn);
        body.appendChild(tr);
      });
    } catch (e) {
      showErr("channelsErr", String(e && e.message ? e.message : e));
    }
  }

  function renderLb() {
    var out = el("lbOut");
    if (!channels.length) { out.innerHTML = '<p class="muted">No channels yet.</p>'; return; }
    var total = 0;
    channels.forEach(function (c) { total += c.priority || 0; });
    var html = "<table><thead><tr><th>Bot</th><th>Priority</th><th>Weight</th><th>Files / chunks / bytes</th></tr></thead><tbody>";
    channels.forEach(function (c) {
      var w = total ? Math.round(((c.priority || 0) / total) * 100) : 0;
      html += "<tr><td>" + esc(c.name) + " (@" + esc(c.bot_username || "?") + ")</td><td>" + esc(c.priority) + "</td><td>" + w + "%</td><td><span class='badge na'>Not available</span></td></tr>";
    });
    html += "</tbody></table>";
    out.innerHTML = html;
  }

  function paintHealth(channelId) {
    var h = healthResults[channelId];
    var badge = document.querySelector('[data-health="' + channelId + '"]');
    if (!badge || !h) return;
    if (h.failed) {
      badge.textContent = "Check failed";
      badge.className = "badge down";
      badge.title = h.error || "";
      return;
    }
    badge.textContent = h.reachable ? "Reachable" : "Unreachable";
    badge.className = h.reachable ? "badge" : "badge down";
    badge.title = "Last checked " + fmtTime(h.last_checked_at) + (h.error ? " — " + h.error : "");
  }

  // One "refresh everything" action for the pool: re-load the list and
  // stats, then health-check every bot. A per-bot failure is shown on
  // that bot's row only and never hides the list.
  async function refreshPool() {
    if (!token) return;
    var btn = el("channelsRefreshBtn");
    btn.disabled = true;
    el("poolStatus").textContent = "Refreshing…";
    try {
      await loadChannels();
      await loadStats();
      await Promise.all(channels.map(async function (c) {
        try {
          healthResults[c.id] = await api("/api/channels/" + encodeURIComponent(c.id) + "/health");
        } catch (e) {
          healthResults[c.id] = { reachable: false, last_checked_at: null, failed: true, error: String(e && e.message ? e.message : e) };
        }
        paintHealth(c.id);
      }));
      el("poolStatus").textContent = "Refreshed " + fmtTime(new Date().toISOString()) + ".";
    } finally {
      btn.disabled = false;
    }
  }

  async function toggleChannel(c, enabled) {
    try { await api("/api/channels/" + encodeURIComponent(c.id), { method: "PATCH", body: { enabled: enabled } }); await loadChannels(); }
    catch (e) { showErr("channelsErr", String(e && e.message ? e.message : e)); }
  }
  async function addChannel() {
    showErr("addChannelErr", null);
    var name = el("chName").value.trim();
    var chatId = el("chChatId").value.trim();
    var botToken = cleanBotToken(el("chBotToken").value);
    var pri = parseInt(el("chPriority").value, 10);
    if (!chatId || !botToken) { showErr("addChannelErr", "Channel chat ID and bot token are required. The name is optional — leave it blank to use the bot's name."); return; }
    if (chatId.indexOf("ch_") === 0 || chatId.indexOf("bot_") === 0 || chatId.indexOf("cred_") === 0 || chatId.indexOf("tok_") === 0) {
      showErr("addChannelErr", "That looks like an internal ID (ch_…), not a Telegram channel ID. Use the Telegram channel ID (e.g. -100…).");
      return;
    }
    if (!pri || pri < 1 || pri > 1000) pri = 100;
    try {
      await api("/api/channels", { method: "POST", body: { name: name || undefined, chat_id: chatId, bot_token: botToken, priority: pri } });
      closeAdd();
      await loadChannels();
      await loadStats();
    } catch (e) { showErr("addChannelErr", String(e && e.message ? e.message : e)); }
  }

  function openAdd() {
    closeEdit();
    showErr("addChannelErr", null);
    el("addCard").style.display = "";
    el("chName").focus();
  }

  function closeAdd() {
    el("addCard").style.display = "none";
    el("chName").value = "";
    el("chChatId").value = "";
    el("chBotToken").value = "";
    el("chPriority").value = "100";
    showErr("addChannelErr", null);
  }

  function openEdit(c) {
    closeAdd();
    showErr("editErr", null);
    el("edId").value = c.id;
    el("edName").value = c.name || "";
    el("edChatId").value = c.chat_id || "";
    el("edPriority").value = String(c.priority || 100);
    el("edEnabled").checked = !!c.enabled;
    el("edToken").value = "";
    el("editCard").style.display = "";
    el("editCard").scrollIntoView();
  }

  function closeEdit() {
    el("editCard").style.display = "none";
    el("edId").value = "";
    el("edToken").value = "";
    showErr("editErr", null);
  }

  async function saveEdit() {
    showErr("editErr", null);
    var id = el("edId").value;
    var name = el("edName").value.trim();
    var chatId = el("edChatId").value.trim();
    var pri = parseInt(el("edPriority").value, 10);
    var newToken = cleanBotToken(el("edToken").value);
    if (!id || !name || !chatId) { showErr("editErr", "Name and channel chat ID are required."); return; }
    if (!pri || pri < 1 || pri > 1000) { showErr("editErr", "Priority must be 1-1000."); return; }
    if (chatId.indexOf("ch_") === 0 || chatId.indexOf("bot_") === 0 || chatId.indexOf("cred_") === 0 || chatId.indexOf("tok_") === 0) {
      showErr("editErr", "That looks like an internal ID (ch_…), not a Telegram channel ID. Use the Telegram channel ID (e.g. -100…).");
      return;
    }
    try {
      await api("/api/channels/" + encodeURIComponent(id), { method: "PATCH", body: { name: name, chat_id: chatId, priority: pri, enabled: el("edEnabled").checked } });
      if (newToken) {
        await api("/api/channels/" + encodeURIComponent(id) + "/credentials", { method: "POST", body: { bot_token: newToken } });
      }
      closeEdit();
      await loadChannels();
      await loadStats();
    } catch (e) { showErr("editErr", String(e && e.message ? e.message : e)); }
  }

  async function loadFiles() {
    if (!token) return;
    showErr("filesErr", null);
    try {
      var path = "/api/files?limit=50" + (filesCursor ? "&cursor=" + encodeURIComponent(filesCursor) : "");
      var res = await api(path);
      var rows = res.files || [];
      if (!filesCursor) { filesCache = rows; } else { filesCache = filesCache.concat(rows); }
      filesCursor = res.next_cursor || null;
      el("filesNextBtn").style.display = filesCursor ? "" : "none";
      renderFiles();
    } catch (e) { showErr("filesErr", String(e && e.message ? e.message : e)); }
  }

  function renderFiles() {
    var q = (el("fileSearch").value || "").toLowerCase();
    var body = el("filesBody");
    body.innerHTML = "";
    var shown = filesCache.filter(function (f) { return !q || (f.filename || "").toLowerCase().indexOf(q) !== -1; });
    if (!shown.length) { body.innerHTML = '<tr><td colspan="5" class="muted">No files yet.</td></tr>'; return; }
    shown.forEach(function (f) {
      var tr = document.createElement("tr");
      tr.innerHTML = "<td>" + esc(f.filename) + "<br><span class='muted'>" + esc(f.file_id) + "</span></td>"
        + "<td>" + esc(fmtBytes(f.size_bytes)) + "</td>"
        + "<td>" + esc(f.chunk_count) + "</td>"
        + "<td>" + esc(fmtTime(f.created_at)) + "</td><td></td>";
      var cell = tr.lastChild;
      // Watch is the primary action for video, Listen for audio; Download
      // and Copy signed link stay secondary, Delete stays danger.
      var kind = playableKind(f);
      if (kind === "video") {
        var watchBtn = document.createElement("button");
        watchBtn.textContent = "Watch";
        watchBtn.onclick = function () { openPlayer(f, "video"); };
        cell.appendChild(watchBtn); cell.appendChild(document.createTextNode(" "));
      } else if (kind === "audio") {
        var listenBtn = document.createElement("button");
        listenBtn.textContent = "Listen";
        listenBtn.onclick = function () { openPlayer(f, "audio"); };
        cell.appendChild(listenBtn); cell.appendChild(document.createTextNode(" "));
      }
      var dlBtn = document.createElement("button");
      dlBtn.className = "secondary"; dlBtn.textContent = "Download";
      dlBtn.onclick = function () { downloadFile(f); };
      var linkBtn = document.createElement("button");
      linkBtn.className = "secondary"; linkBtn.textContent = "Copy signed link";
      linkBtn.onclick = function () { copySignedLink(f, linkBtn); };
      var delBtn = document.createElement("button");
      delBtn.className = "danger"; delBtn.textContent = "Delete";
      delBtn.onclick = function () { deleteFile(f); };
      cell.appendChild(dlBtn); cell.appendChild(document.createTextNode(" "));
      cell.appendChild(linkBtn); cell.appendChild(document.createTextNode(" "));
      cell.appendChild(delBtn);
      body.appendChild(tr);
    });
  }

  function playableKind(f) {
    var mime = String(f.mime_type || "").toLowerCase();
    var name = String(f.filename || "").toLowerCase();
    if (mime.indexOf("video/") === 0 || /\\.(mp4|webm|mov|m4v|mkv)$/.test(name)) return "video";
    if (mime.indexOf("audio/") === 0 || /\\.(mp3|wav|ogg|oga|m4a|flac)$/.test(name)) return "audio";
    return null;
  }

  function showPlayerErr(msg) {
    showErr("playerErr", msg);
    el("playerFreshBtn").style.display = "";
  }

  function onPlayerError() {
    showPlayerErr("This file could not be played — the signed link may have expired, or the format is not supported by this browser.");
  }

  async function openPlayer(f, kind) {
    playerFile = f; playerKind = kind;
    el("playerTitle").textContent = f.filename;
    showErr("playerErr", null);
    el("playerFreshBtn").style.display = "none";
    el("playerOverlay").classList.add("open");
    await loadPlayer();
  }

  async function loadPlayer() {
    if (!playerFile) return;
    try {
      var res = await api("/api/files/" + encodeURIComponent(playerFile.file_id) + "/download-url", { method: "POST", body: {} });
      var url = absUrl(res.download_url);
      var media = playerKind === "video" ? el("playerVideo") : el("playerAudio");
      var other = playerKind === "video" ? el("playerAudio") : el("playerVideo");
      other.pause(); other.removeAttribute("src"); other.load(); other.style.display = "none";
      media.style.display = "";
      media.src = url;
      media.load();
      var play = media.play();
      if (play && play.catch) play.catch(function () { /* autoplay blocked; the user can press play */ });
    } catch (e) {
      showPlayerErr("Could not get a signed link: " + String(e && e.message ? e.message : e));
    }
  }

  function closePlayer() {
    var v = el("playerVideo"); var a = el("playerAudio");
    v.pause(); a.pause();
    v.removeAttribute("src"); a.removeAttribute("src");
    v.load(); a.load();
    el("playerOverlay").classList.remove("open");
    playerFile = null; playerKind = null;
  }

  async function downloadFile(f) {
    try {
      var res = await api("/api/files/" + encodeURIComponent(f.file_id) + "/download-url", { method: "POST", body: {} });
      window.open(res.download_url + "&download=1", "_blank");
    } catch (e) { showErr("filesErr", String(e && e.message ? e.message : e)); }
  }
  async function copySignedLink(f, btn) {
    try {
      var res = await api("/api/files/" + encodeURIComponent(f.file_id) + "/download-url", { method: "POST", body: {} });
      var url = absUrl(res.download_url);
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(url); }
      else { window.prompt("Copy the signed link:", url); return; }
      if (btn) { btn.textContent = "Copied"; setTimeout(function () { btn.textContent = "Copy signed link"; }, 1500); }
    } catch (e) { showErr("filesErr", String(e && e.message ? e.message : e)); }
  }
  async function deleteFile(f) {
    if (!window.confirm("Delete " + f.filename + "? This is a logical delete; Telegram cleanup runs as a background job.")) return;
    try {
      var res = await api("/api/files/" + encodeURIComponent(f.file_id), { method: "DELETE" });
      window.alert("Deleting. Cleanup job: " + (res.cleanup_job_id || "?"));
      filesCursor = null;
      await loadFiles();
      await loadStats();
    } catch (e) { showErr("filesErr", String(e && e.message ? e.message : e)); }
  }

  async function startUpload() {
    showErr("upErr", null);
    var input = el("upFile");
    var file = input.files && input.files[0];
    if (!file) { showErr("upErr", "Pick a file first."); return; }
    if (!token) { showErr("upErr", "Connect above first."); return; }
    var channel = el("upChannel").value || undefined;
    var allowFailover = el("upFailover").checked;
    uploadAbort = new AbortController();
    el("startUploadBtn").disabled = true;
    el("cancelUploadBtn").disabled = false;
    el("upProgress").style.display = "";
    try {
      var created = await api("/api/uploads", {
        method: "POST",
        body: { filename: file.name, mime_type: file.type || "application/octet-stream", size: file.size, channel: channel, allow_failover: allowFailover },
        signal: uploadAbort.signal
      });
      currentUploadId = created.upload_id;
      var cap = "";
      try { cap = new URL(created.upload_url, window.location.origin).searchParams.get("token") || ""; } catch (e) { cap = ""; }
      if (!cap) throw new Error("Upload session did not return a transfer capability.");
      var total = created.total_chunks;
      var chunkSize = created.chunk_size || CHUNK;
      for (var part = 0; part < total; part++) {
        if (uploadAbort.signal.aborted) throw new Error("Upload cancelled.");
        var start = part * chunkSize;
        var end = Math.min(start + chunkSize, file.size);
        var slice = file.slice(start, end);
        var put = await fetch("/transfer/uploads/" + encodeURIComponent(created.upload_id) + "/" + part + "?token=" + encodeURIComponent(cap), {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: slice,
          signal: uploadAbort.signal
        });
        if (!put.ok) {
          var t = await put.text();
          throw new Error(apiErrorText(put.status, t));
        }
        var pct = Math.round(((part + 1) / total) * 100);
        el("upProgress").value = pct;
        el("upStatus").textContent = "Part " + (part + 1) + " of " + total + " uploaded (" + pct + "%).";
      }
      var done = await api("/api/uploads/" + encodeURIComponent(created.upload_id) + "/complete", { method: "POST", body: {} });
      el("upStatus").textContent = "Upload complete. File ID: " + done.file_id + " (" + fmtBytes(done.size_bytes) + ", " + done.chunk_count + " chunks).";
      filesCursor = null;
      await loadFiles();
      await loadStats();
    } catch (e) {
      if (uploadAbort && uploadAbort.signal.aborted) { el("upStatus").textContent = "Upload cancelled."; }
      else { showErr("upErr", String(e && e.message ? e.message : e)); }
    }
    el("startUploadBtn").disabled = false;
    el("cancelUploadBtn").disabled = true;
  }

  async function cancelUpload() {
    if (uploadAbort) uploadAbort.abort();
    if (currentUploadId && token) {
      try { await api("/api/uploads/" + encodeURIComponent(currentUploadId), { method: "DELETE" }); } catch (e) {}
    }
    el("upStatus").textContent = "Upload cancelled.";
  }

  async function lookupUpload(complete) {
    showErr("lookupErr", null);
    var id = el("lookupId").value.trim();
    if (!id) { showErr("lookupErr", "Enter an upload ID."); return; }
    try {
      var out;
      if (complete) { out = await api("/api/uploads/" + encodeURIComponent(id) + "/complete", { method: "POST", body: {} }); }
      else { out = await api("/api/uploads/" + encodeURIComponent(id)); }
      var pre = el("lookupOut");
      pre.style.display = "";
      pre.textContent = JSON.stringify(out, null, 2);
    } catch (e) { showErr("lookupErr", String(e && e.message ? e.message : e)); }
  }

  async function lookupJob() {
    showErr("jobErr", null);
    var id = el("jobId").value.trim();
    if (!id) { showErr("jobErr", "Enter a cleanup job ID."); return; }
    try {
      var out = await api("/api/cleanup-jobs/" + encodeURIComponent(id));
      var pre = el("jobOut");
      pre.style.display = "";
      pre.textContent = JSON.stringify(out, null, 2);
    } catch (e) { showErr("jobErr", String(e && e.message ? e.message : e)); }
  }

  async function refreshAll() {
    await loadStats();
    await loadChannels();
    filesCursor = null;
    await loadFiles();
  }

  function switchTab(name) {
    document.querySelectorAll("#tabs button").forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-tab") === name); });
    document.querySelectorAll(".panel").forEach(function (p) { p.classList.toggle("active", p.id === "tab-" + name); });
    try { localStorage.setItem(TAB_KEY, name); } catch (e) {}
  }

  function init() {
    el("origin").textContent = window.location.origin;
    el("mcpUrl").textContent = window.location.origin + "/mcp";
    el("mcpExample").textContent = 'claude mcp add --transport http telegram-storage ' + window.location.origin + '/mcp --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"';
    document.querySelectorAll("#tabs button").forEach(function (b) {
      b.addEventListener("click", function () { switchTab(b.getAttribute("data-tab")); });
    });
    el("connectBtn").addEventListener("click", connect);
    el("disconnectBtn").addEventListener("click", disconnect);
    el("token").addEventListener("keydown", function (e) { if (e.key === "Enter") connect(); });
    el("refreshBtn").addEventListener("click", refreshAll);
    el("channelsRefreshBtn").addEventListener("click", refreshPool);
    el("filesRefreshBtn").addEventListener("click", function () { filesCursor = null; loadFiles(); });
    el("playerCloseBtn").addEventListener("click", closePlayer);
    el("playerFreshBtn").addEventListener("click", function () {
      showErr("playerErr", null);
      el("playerFreshBtn").style.display = "none";
      loadPlayer();
    });
    el("playerVideo").addEventListener("error", onPlayerError);
    el("playerAudio").addEventListener("error", onPlayerError);
    el("playerOverlay").addEventListener("click", function (e) {
      if (e.target === el("playerOverlay")) closePlayer();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && el("playerOverlay").classList.contains("open")) closePlayer();
    });
    el("filesNextBtn").addEventListener("click", loadFiles);
    el("fileSearch").addEventListener("input", renderFiles);
    el("addBotBtn").addEventListener("click", function () {
      if (el("addCard").style.display === "none") openAdd(); else closeAdd();
    });
    el("addChannelBtn").addEventListener("click", addChannel);
    el("cancelAddBtn").addEventListener("click", closeAdd);
    el("saveEditBtn").addEventListener("click", saveEdit);
    el("cancelEditBtn").addEventListener("click", closeEdit);
    el("jobLookupBtn").addEventListener("click", lookupJob);
    el("lookupBtn").addEventListener("click", function () { lookupUpload(false); });
    el("completeBtn").addEventListener("click", function () { lookupUpload(true); });
    el("startUploadBtn").addEventListener("click", startUpload);
    el("cancelUploadBtn").addEventListener("click", cancelUpload);
    var drop = el("dropZone");
    drop.addEventListener("dragover", function (e) { e.preventDefault(); });
    drop.addEventListener("drop", function (e) {
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) { el("upFile").files = e.dataTransfer.files; }
    });
    var savedTab = "";
    try { savedTab = localStorage.getItem(TAB_KEY) || ""; } catch (e) {}
    if (savedTab) switchTab(savedTab);
    var saved = "";
    try { saved = localStorage.getItem(TOKEN_KEY) || ""; } catch (e) {}
    if (saved) {
      var cleaned = cleanToken(saved);
      if (cleaned && cleaned !== saved) { try { localStorage.setItem(TOKEN_KEY, cleaned); } catch (e) {} }
      if (cleaned) {
        token = cleaned;
        el("token").value = cleaned;
        setConnected(true, "Reconnecting…");
        connect();
      }
    }
  }
  document.addEventListener("DOMContentLoaded", init);
})();
</script>
</body>
</html>
`;

export function adminPageResponse(): Response {
  return new Response(ADMIN_HTML, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

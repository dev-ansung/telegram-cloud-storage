// GET /docs: self-contained HTML from the same spec object as
// /openapi.json. No CDN, no JavaScript, no interactive console, no
// token field — a reference page that asks for a token teaches people
// to paste tokens into reference pages. Collapsible is <details>;
// colours are the dashboard's (web/src/index.css).

import { CURL_QUICKSTART, SINGLE_UPLOAD_CURL } from "./quickstart";
import {
  type OperationView,
  contentLines,
  parameterLine,
  responseDescription,
  specView,
} from "./view";

const esc = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** Escaped text with the two marks our descriptions use: **bold**, `code`. */
function rich(text: string): string {
  return esc(text)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

const paragraphs = (text: string): string =>
  text
    .split(/\n\n+/)
    .filter(Boolean)
    .map((p) => `<p>${rich(p.replaceAll("\n", " "))}</p>`)
    .join("");

let schemaNames = new Set<string>();

function contentHtml(lines: string[]): string {
  return lines
    .map((line) => {
      if (line.includes("\n")) {
        const split = line.indexOf(": ");
        return `<li>${esc(line.slice(0, split))}<pre>${esc(line.slice(split + 2))}</pre></li>`;
      }
      const match = /^(.*: )([A-Z]\w+)$/.exec(line);
      if (match && schemaNames.has(match[2] as string)) {
        return `<li>${esc(match[1] as string)}<a href="#schema-${match[2]}">${match[2]}</a></li>`;
      }
      return `<li>${esc(line)}</li>`;
    })
    .join("");
}

function operationHtml(operation: OperationView): string {
  const parts: string[] = [];
  parts.push(`<p class="auth">${esc(operation.auth)}</p>`);
  if (operation.description) parts.push(paragraphs(operation.description));
  if (operation.parameters.length) {
    parts.push(
      `<h4>Parameters</h4><ul>${operation.parameters
        .map((p) => `<li><code>${esc(parameterLine(p))}</code></li>`)
        .join("")}</ul>`,
    );
  }
  if (operation.requestBody) {
    parts.push(
      `<h4>Request body${operation.requestBody.required ? " (required)" : ""}</h4>` +
        `<ul>${contentHtml(contentLines(operation.requestBody))}</ul>`,
    );
  }
  const responses = operation.responses
    .map(([code, response]) => {
      const content = contentLines(response).filter((line) => line.includes(":"));
      const body = content.length ? `<ul>${contentHtml(content)}</ul>` : "";
      return `<li><strong>${code}</strong> ${rich(responseDescription(response))}${body}</li>`;
    })
    .join("");
  parts.push(`<h4>Responses</h4><ul>${responses}</ul>`);
  const badge = `<span class="method ${operation.method.toLowerCase()}">${operation.method}</span>`;
  const head =
    `${badge} <code class="path">${esc(operation.path)}</code> ` +
    `<span class="summary">${esc(operation.summary)}</span>`;
  return `<details class="op"><summary>${head}</summary><div class="op-body">${parts.join("")}</div></details>`;
}

const CSS = `
:root{--bg:#f2f8fd;--ink:#0c1d33;--card:#fff;--blue:#229ed9;--primary:#1478ad;
--muted:#54687c;--border:#d9e7f2;--wash:#edf4fa}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:880px;margin:0 auto;padding:20px 16px 64px}
header{background:var(--ink);color:#fff;padding:28px 16px 22px}
header .in{max-width:880px;margin:0 auto}
h1{margin:0 0 6px;font-size:26px;line-height:1.2}
header p{margin:0;color:#bcd9ee}
header a{color:#7cc7ee}
nav{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 4px}
nav a{background:var(--card);border:1px solid var(--border);border-radius:999px;
padding:5px 13px;text-decoration:none;color:var(--primary);font-size:14px}
h2{margin:36px 0 4px;font-size:21px}
h2+p{color:var(--muted);margin-top:0}
h4{margin:16px 0 6px;font-size:14px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
a{color:var(--primary)}
code{font:13.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--wash);
padding:1px 5px;border-radius:5px;overflow-wrap:anywhere}
pre{background:var(--ink);color:#dceefb;padding:14px;border-radius:10px;overflow:auto;
font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
details.op{background:var(--card);border:1px solid var(--border);border-radius:12px;
margin:10px 0;padding:0}
details.op summary{cursor:pointer;padding:13px 15px;list-style:none}
details.op summary::-webkit-details-marker{display:none}
.op-body{padding:2px 15px 14px;border-top:1px solid var(--border)}
.method{display:inline-block;min-width:58px;text-align:center;color:#fff;border-radius:6px;
padding:2px 7px;font-size:12px;font-weight:700;letter-spacing:.03em;vertical-align:1px}
.get{background:var(--primary)}.post{background:#0f766e}.put{background:#b45309}
.patch{background:#6d28d9}.delete{background:#c2362f}.head{background:#54687c}
.path{background:none;font-weight:600}
.summary{color:var(--muted)}
.auth{color:var(--primary);font-weight:600;margin:12px 0 4px}
ul{margin:6px 0;padding-left:20px}
li{margin:4px 0}
.schema{background:var(--card);border:1px solid var(--border);border-radius:12px;
padding:4px 15px 10px;margin:10px 0}
footer{color:var(--muted);font-size:14px;margin-top:44px}
.table-wrap{overflow-x:auto;background:var(--card);border:1px solid var(--border);border-radius:12px}
table{border-collapse:collapse;width:100%;min-width:640px;font-size:14px}
th,td{text-align:left;vertical-align:top;padding:10px 12px;border-top:1px solid var(--border)}
thead th{border-top:0;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}
`;

/**
 * The one home of the app pattern (SECURITY.md points here rather than
 * repeating it). Rows are guidance, not presets: explicit scopes, and
 * the residuals stated in the last column are real scope behaviour.
 */
const OWNERSHIP_PATTERN = `<h2 id="ownership-pattern">Ownership: tokens are not isolation</h2>
<p><strong>The owner is the boundary.</strong> A new token under an existing
owner reaches that owner's files, per its scopes — creating a token for an
app isolates nothing unless the app gets its own owner. For an app with
public and private files:</p>
<div class="table-wrap"><table>
<thead><tr><th>Token</th><th>Owner</th><th>Scopes</th><th>Notes</th></tr></thead>
<tbody>
<tr><td>Public read</td><td><code>app_public</code></td>
<td><code>files:download</code></td>
<td>Serves published files by ID; cannot list. The same scope also mints
signed URLs and share aliases.</td></tr>
<tr><td>Public writer</td><td><code>app_public</code></td>
<td><code>uploads:create/read/complete/cancel</code></td>
<td>Publishing pipeline only; add <code>files:delete</code> only if it
unpublishes. Keep it out of the public-facing service.</td></tr>
<tr><td>Private operations</td><td><code>app_private</code></td>
<td>Uploads plus <code>files:read/download</code>, delete as needed</td>
<td>Quarantine and processing artifacts. Third parties get short-lived
signed URLs, never this token.</td></tr>
<tr><td>Guest invitations</td><td><code>app_private</code></td>
<td><code>uploads:create</code> + <code>uploads:complete</code></td>
<td>Mints invitations into the private owner. Those scopes also upload
directly — there is no invitation-only scope.</td></tr>
<tr><td>Root</td><td>Yours</td><td>All 12</td>
<td>Administration and cleanup. Never in an app's environment.</td></tr>
</tbody></table></div>
<p>All tokens stay server-side. After minting, <code>GET /api/me</code>
confirms the owner you actually got.</p>`;

let cached: string | null = null;

export function docsHtml(): string {
  if (cached) return cached;
  const spec = specView();
  schemaNames = new Set(spec.schemas.map(([name]) => name));
  const nav = [
    ["ownership-pattern", "Ownership"],
    ...[...spec.tags.map((t) => t.name), "Schemas"].map(
      (name) => [name.toLowerCase(), name] as const,
    ),
  ]
    .map(([href, name]) => `<a href="#${href}">${name}</a>`)
    .join("");
  const sections = spec.tags
    .map((tag) =>
      [
        `<h2 id="${tag.name.toLowerCase()}">${tag.name}</h2>`,
        `<p>${esc(tag.description)}</p>`,
        tag.operations.map(operationHtml).join(""),
      ].join(""),
    )
    .join("");
  const schemas = spec.schemas
    .map(
      ([name, schema]) =>
        `<details class="schema" id="schema-${name}"><summary><strong>${name}</strong></summary>` +
        `<pre>${esc(JSON.stringify(schema, null, 2))}</pre></details>`,
    )
    .join("");
  cached = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(spec.title)} — API reference</title><style>${CSS}</style></head>
<body><header><div class="in"><h1>${esc(spec.title)} API</h1>
<p>Version ${esc(spec.version)} · <a href="/openapi.json">openapi.json</a> ·
<a href="/llms.txt">llms.txt</a> · <a href="/docs.md">docs.md</a></p></div></header>
<main><nav>${nav}</nav>
${paragraphs(spec.description)}
${OWNERSHIP_PATTERN}
<h2 id="small-files">Small files: one request</h2>
<p>One chunk or less, raw bytes, <code>POST /api/files?filename=...</code> — the Uploads section below is the contract. Multipart (next) stays the path for larger files, resume, pinned bots, and preflight.</p>
<pre>${esc(SINGLE_UPLOAD_CURL)}</pre>
<h2 id="quickstart">Curl: upload, resume, complete, download</h2>
<pre>${esc(CURL_QUICKSTART)}</pre>
${sections}
<h2 id="schemas">Schemas</h2><p>Component schemas, exactly as the spec carries them.</p>
${schemas}
<footer>Paths and methods are generated from the router itself; a route cannot
ship undocumented. No console and no token field here, on purpose — use curl,
your own client, or MCP.</footer></main></body></html>`;
  return cached;
}

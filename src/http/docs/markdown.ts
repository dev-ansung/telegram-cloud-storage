// GET /docs.md, rendered from the same spec object as /openapi.json.

import { CURL_QUICKSTART, SINGLE_UPLOAD_CURL } from "./quickstart";
import {
  type OperationView,
  contentLines,
  parameterLine,
  responseDescription,
  specView,
} from "./view";

/** Ref names stay inline; an inline schema gets a code block. */
function contentMarkdown(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (!line.includes("\n")) {
      out.push(`- ${line}`);
      continue;
    }
    const split = line.indexOf(": ");
    out.push(`- ${line.slice(0, split)}:`, "", "```json", line.slice(split + 2), "```");
  }
  return out;
}

function operationMarkdown(operation: OperationView): string {
  const lines = [
    `### ${operation.method} ${operation.path}`,
    "",
    `**${operation.summary}.** ${operation.auth}.`,
    "",
  ];
  if (operation.description) lines.push(operation.description, "");
  if (operation.parameters.length) {
    lines.push("Parameters:", "");
    for (const p of operation.parameters) lines.push(`- \`${parameterLine(p)}\``);
    lines.push("");
  }
  if (operation.requestBody) {
    lines.push(
      `Request body${operation.requestBody.required ? " (required)" : ""}:`,
      "",
      ...contentMarkdown(contentLines(operation.requestBody)),
      "",
    );
  }
  lines.push("Responses:", "");
  for (const [code, response] of operation.responses) {
    const content = contentLines(response).filter((line) => line.includes(":"));
    const inline = content.filter((line) => !line.includes("\n"));
    lines.push(
      `- **${code}** ${responseDescription(response)}${inline.length ? ` (${inline.join("; ")})` : ""}`,
    );
    lines.push(...contentMarkdown(content.filter((line) => line.includes("\n"))));
  }
  lines.push("");
  return lines.join("\n");
}

let cached: string | null = null;

export function docsMarkdown(): string {
  if (cached) return cached;
  const spec = specView();
  const parts = [
    `# ${spec.title} — API reference`,
    "",
    [
      `Version ${spec.version}. Machine contract: [openapi.json](/openapi.json) ·`,
      "agent guide: [llms.txt](/llms.txt). Generated from the same spec object;",
      "paths and methods come from the router itself.",
    ].join(" "),
    "",
    spec.description,
    "",
    "## Small files: one request",
    "",
    "One chunk or less, raw bytes, `POST /api/files?filename=...` — the " +
      "Uploads section below is the contract. Multipart (next) stays the " +
      "path for larger files, resume, pinned bots, and preflight.",
    "",
    "```bash",
    SINGLE_UPLOAD_CURL,
    "```",
    "",
    "## Curl: upload, resume, complete, download",
    "",
    "```bash",
    CURL_QUICKSTART,
    "```",
    "",
  ];
  for (const tag of spec.tags) {
    parts.push(`## ${tag.name}`, "", tag.description, "");
    for (const operation of tag.operations) parts.push(operationMarkdown(operation));
  }
  parts.push("## Schemas", "");
  for (const [name, schema] of spec.schemas) {
    parts.push(`### ${name}`, "", "```json", JSON.stringify(schema, null, 2), "```", "");
  }
  cached = parts.join("\n");
  return cached;
}

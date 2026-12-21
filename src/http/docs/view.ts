// One reading of the spec object, shared by the HTML and Markdown
// renderers so /docs and /docs.md can never describe different APIs.
// Both render the same document /openapi.json serves; neither has a
// console, a token field, or any JavaScript.

import type { JsonObject } from "./helpers";
import { openApiDocument } from "./openapi";

export interface OperationView {
  method: string;
  path: string;
  tag: string;
  summary: string;
  description: string;
  auth: string;
  parameters: JsonObject[];
  requestBody: JsonObject | null;
  responses: Array<[string, JsonObject]>;
}

const asObject = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null ? (value as JsonObject) : {};
const asString = (value: unknown): string => (typeof value === "string" ? value : "");

const AUTH_LABELS: Record<string, string> = {
  public: "Public, no token",
  "any-token": "Bearer token, any scopes",
  "signed-upload-capability": "Signed upload capability (?token=), no bearer token",
  "signed-download-capability": "Signed download capability (?token=), no bearer token",
  "upload-invitation": "Upload invitation in the body, no bearer token",
  "guest-session": "X-Guest-Capability header, no bearer token",
  alias: "The short name itself is the credential",
};

function authLabel(operation: JsonObject): string {
  const kind = asString(operation["x-auth"]);
  const scopes = operation["x-required-scopes"];
  const anyOf = operation["x-required-scopes-any-of"];
  if (kind === "root") return "Root bearer token (all 12 scopes)";
  if (Array.isArray(anyOf)) return `Bearer token, one of: ${anyOf.join(", ")} (by link type)`;
  if (Array.isArray(scopes) && scopes.length) return `Bearer token · ${scopes.join(" + ")}`;
  return AUTH_LABELS[kind] ?? kind;
}

export function specView(): {
  title: string;
  version: string;
  description: string;
  tags: Array<{ name: string; description: string; operations: OperationView[] }>;
  schemas: Array<[string, JsonObject]>;
} {
  const spec = openApiDocument();
  const info = asObject(spec.info);
  const operations: OperationView[] = [];
  for (const [path, methods] of Object.entries(asObject(spec.paths))) {
    for (const [method, raw] of Object.entries(asObject(methods))) {
      const operation = asObject(raw);
      operations.push({
        method: method.toUpperCase(),
        path,
        tag: asString((operation.tags as unknown[])?.[0]),
        summary: asString(operation.summary),
        description: asString(operation.description),
        auth: authLabel(operation),
        parameters: Array.isArray(operation.parameters) ? operation.parameters.map(asObject) : [],
        requestBody: operation.requestBody ? asObject(operation.requestBody) : null,
        responses: Object.entries(asObject(operation.responses)).map(([code, r]) => [
          code,
          asObject(r),
        ]),
      });
    }
  }
  const tags = (spec.tags as unknown[]).map((raw) => {
    const tag = asObject(raw);
    const name = asString(tag.name);
    return {
      name,
      description: asString(tag.description),
      operations: operations.filter((o) => o.tag === name),
    };
  });
  const schemas = Object.entries(asObject(asObject(spec.components).schemas)).map(
    ([name, schema]) => [name, asObject(schema)] as [string, JsonObject],
  );
  return {
    title: asString(info.title),
    version: asString(info.version),
    description: asString(info.description),
    tags,
    schemas,
  };
}

/** A $ref as its name, anything else as pretty JSON. */
export function schemaText(schema: unknown): string {
  const object = asObject(schema);
  const ref = asString(object.$ref);
  if (ref) return ref.split("/").pop() ?? ref;
  return JSON.stringify(schema, null, 2);
}

/** "application/json: UploadCreated" lines for a body or response. */
export function contentLines(holder: JsonObject): string[] {
  const ref = asString(holder.$ref);
  if (ref) return [ref.split("/").pop() ?? ref];
  return Object.entries(asObject(holder.content)).map(
    ([type, media]) => `${type}: ${schemaText(asObject(media).schema)}`,
  );
}

export function responseDescription(response: JsonObject): string {
  const ref = asString(response.$ref);
  if (!ref) return asString(response.description);
  const name = ref.split("/").pop() ?? "";
  const components = asObject(openApiDocument().components);
  return asString(asObject(asObject(components.responses)[name]).description);
}

export function parameterLine(parameter: JsonObject): string {
  const required = parameter.required ? ", required" : "";
  const schema = asObject(parameter.schema);
  const type = asString(schema.type) || "string";
  const head = `${asString(parameter.name)} (${asString(parameter.in)}, ${type}${required})`;
  return parameter.description ? `${head} — ${asString(parameter.description)}` : head;
}

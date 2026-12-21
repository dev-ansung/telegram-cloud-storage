// Building blocks for the OpenAPI document (TECHNICAL.md §11.4).
//
// The spec is hand-written against the handlers — there is no schema
// library in the router to generate it from — and kept honest by
// test/api-docs.test.ts: route+method parity against the dispatch
// tables themselves, and a behavioural scope probe per bearer route.
// These helpers exist so each operation reads as its contract, not as
// OpenAPI boilerplate. Types stay loose on purpose: this is a JSON
// document, and the tests check the shape that matters ($refs resolve,
// path parameters match templates, operationIds are unique).

import { SCOPES, type Scope } from "../../auth/api-tokens";

export type JsonObject = Record<string, unknown>;
export type Paths = Record<string, Record<string, JsonObject>>;

// ---- JSON Schema fragments ----

export const str = (description?: string): JsonObject => ({
  type: "string",
  ...(description ? { description } : {}),
});
export const int = (description?: string): JsonObject => ({
  type: "integer",
  ...(description ? { description } : {}),
});
export const bool = (description?: string): JsonObject => ({
  type: "boolean",
  ...(description ? { description } : {}),
});
/** ISO 8601 UTC, as every timestamp in this API is. */
export const dt = (description?: string): JsonObject => ({
  type: "string",
  format: "date-time",
  ...(description ? { description } : {}),
});
export const ref = (name: string): JsonObject => ({ $ref: `#/components/schemas/${name}` });
export const arr = (items: JsonObject, description?: string): JsonObject => ({
  type: "array",
  items,
  ...(description ? { description } : {}),
});
export const enumStr = (values: string[], description?: string): JsonObject => ({
  type: "string",
  enum: values,
  ...(description ? { description } : {}),
});
/** OpenAPI 3.1 / JSON Schema nullability. */
export function nullable(schema: JsonObject): JsonObject {
  return typeof schema.type === "string"
    ? { ...schema, type: [schema.type, "null"] }
    : { anyOf: [schema, { type: "null" }] };
}
/** Object schema; every property is required unless named optional. */
export function obj(
  properties: Record<string, JsonObject>,
  optional: string[] = [],
  description?: string,
): JsonObject {
  const required = Object.keys(properties).filter((key) => !optional.includes(key));
  return {
    type: "object",
    ...(description ? { description } : {}),
    properties,
    ...(required.length ? { required } : {}),
  };
}

// ---- Authorization, one vocabulary for spec, docs, and tests ----
//
// `x-auth` names the mechanism; `x-required-scopes` is an AND list of
// bearer scopes (all 12 for root). Alias revoke is the one type-
// dependent scope, so it carries `x-required-scopes-any-of` instead.

const bearer = { security: [{ bearerAuth: [] }] };

export const scoped = (...scopes: Scope[]): JsonObject => ({
  ...bearer,
  "x-auth": "bearer",
  "x-required-scopes": scopes,
});
/** Root: the full 12-scope set. There is no separate admin scope. */
export const rootOnly = (): JsonObject => ({
  ...bearer,
  "x-auth": "root",
  "x-required-scopes": [...SCOPES],
});
export const anyToken = (): JsonObject => ({ ...bearer, "x-auth": "any-token" });
/** No bearer token: a signed capability, an alias name, or nothing. */
export const capability = (kind: string): JsonObject => ({ security: [], "x-auth": kind });

// ---- Parameters, bodies, responses ----

export const pathParam = (name: string, description: string, schema = str()): JsonObject => ({
  name,
  in: "path",
  required: true,
  description,
  schema,
});
export const queryParam = (
  name: string,
  description: string,
  schema: JsonObject = str(),
  required = false,
): JsonObject => ({ name, in: "query", required, description, schema });
export const headerParam = (name: string, description: string, required = false): JsonObject => ({
  name,
  in: "header",
  required,
  description,
  schema: str(),
});

export const jsonBody = (schema: JsonObject, required = true): JsonObject => ({
  required,
  content: { "application/json": { schema } },
});

export const jsonResponse = (schema: JsonObject, description = "OK"): JsonObject => ({
  description,
  content: { "application/json": { schema } },
});

const ERROR_RESPONSES: Record<number, string> = {
  400: "BadRequest",
  401: "Unauthorized",
  403: "Forbidden",
  404: "NotFound",
  405: "MethodNotAllowed",
  409: "Conflict",
  413: "TooLarge",
  416: "RangeNotSatisfiable",
  422: "Unprocessable",
  429: "RateLimited",
  502: "UpstreamError",
  503: "Unavailable",
};

/** Error responses by status, referencing the shared components. The
 *  operation description names the codes specific to that route. */
export function errs(...codes: number[]): Record<string, JsonObject> {
  const out: Record<string, JsonObject> = {};
  for (const code of codes) {
    out[String(code)] = { $ref: `#/components/responses/${ERROR_RESPONSES[code]}` };
  }
  return out;
}

/** The bearer-route baseline: no/invalid token, missing scope. */
export const AUTH_ERRORS = [401, 403];

export interface OperationInput {
  id: string;
  tag: string;
  summary: string;
  description?: string;
  auth: JsonObject;
  parameters?: JsonObject[];
  requestBody?: JsonObject;
  responses: Record<string, JsonObject>;
}

export function op(input: OperationInput): JsonObject {
  return {
    tags: [input.tag],
    summary: input.summary,
    ...(input.description ? { description: input.description } : {}),
    operationId: input.id,
    ...input.auth,
    ...(input.parameters?.length ? { parameters: input.parameters } : {}),
    ...(input.requestBody ? { requestBody: input.requestBody } : {}),
    responses: input.responses,
  };
}

// Shared harness for the API-docs tests: the real router over mock
// Telegram and fake D1, plus a deliberately small JSON Schema checker.
// The document itself goes through a standards validator
// (test/api-docs.test.ts); this checker is the other direction —
// live responses against the documented schemas. The spec uses a
// narrow schema vocabulary ($ref, allOf, anyOf, type, enum, required,
// properties, items), and checking exactly that vocabulary, extra
// fields included, is the point.

import type { Env } from "../src/context";
import { handleRequest } from "../src/http/router";
import { type TestEnv, makeTestEnv } from "./test-context";

export interface DocsHarness {
  test: TestEnv;
  env: Env;
  call: (
    method: string,
    path: string,
    options?: {
      token?: string;
      body?: unknown;
      rawBody?: Uint8Array;
      headers?: Record<string, string>;
    },
  ) => Promise<{ status: number; headers: Headers; text: string; json: Record<string, unknown> }>;
}

export async function makeDocsHarness(docsFlag?: string): Promise<DocsHarness> {
  const test = await makeTestEnv(16);
  const env: Env = {
    DB: test.db,
    SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
    MASTER_ENCRYPTION_KEY: test.masterKeyB64,
    CHUNK_SIZE: "16",
    MAX_FILE_SIZE: String(1024 * 1024),
    ...(docsFlag === undefined ? {} : { ENABLE_API_DOCS: docsFlag }),
  };
  const call: DocsHarness["call"] = async (method, path, options = {}) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody as unknown as BodyInit;
      headers["Content-Type"] = "application/octet-stream";
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["Content-Type"] = "application/json";
    }
    const waits: Promise<unknown>[] = [];
    const response = await handleRequest(
      new Request(`https://storage.example.com${path}`, { method, headers, body }),
      env,
      {
        telegramFactory: (token, _max, opts) =>
          test.mock.clientFor(token, opts?.observer, opts?.channelId ?? null),
        waitUntil: (p) => waits.push(p),
      },
    );
    const text = await response.text();
    await Promise.all(waits);
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { status: response.status, headers: response.headers, text, json };
  };
  return { test, env, call };
}

type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj =>
  typeof value === "object" && value !== null ? (value as Obj) : {};

function typeMatches(type: string, value: unknown): boolean {
  if (type === "null") return value === null;
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "number") return typeof value === "number";
  if (type === "array") return Array.isArray(value);
  if (type === "object")
    return typeof value === "object" && value !== null && !Array.isArray(value);
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  return false;
}

/**
 * Errors, empty when the value fits. Extra object properties are
 * errors on purpose: a response field the spec does not name is drift,
 * which is what the representative-response tests exist to catch.
 */
export function schemaErrors(spec: Obj, schema: Obj, value: unknown, path = "$"): string[] {
  const composite = compositeErrors(spec, schema, value, path);
  if (composite) return composite;
  const types = Array.isArray(schema.type)
    ? (schema.type as string[])
    : typeof schema.type === "string"
      ? [schema.type]
      : [];
  if (types.length && !types.some((t) => typeMatches(t, value))) {
    return [`${path}: expected ${types.join("|")}, got ${JSON.stringify(value)?.slice(0, 60)}`];
  }
  const errors: string[] = [];
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} not in enum ${schema.enum.join(",")}`);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) =>
      errors.push(...schemaErrors(spec, asObject(schema.items), item, `${path}[${i}]`)),
    );
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    errors.push(...objectErrors(spec, schema, value as Obj, path));
  }
  return errors;
}

/** $ref / allOf / anyOf, or null when the schema is none of them. */
function compositeErrors(spec: Obj, schema: Obj, value: unknown, path: string): string[] | null {
  if (typeof schema.$ref === "string") {
    const target = resolve(spec, schema);
    return Object.keys(target).length
      ? schemaErrors(spec, target, value, path)
      : [`${path}: unresolved $ref ${schema.$ref}`];
  }
  if (Array.isArray(schema.allOf)) {
    // Properties are split across branches, so extras are judged by
    // the union, not per branch.
    const merged: Obj = { type: "object", properties: {}, required: [] };
    for (const branch of schema.allOf) {
      const resolved = resolve(spec, asObject(branch));
      Object.assign(merged.properties as Obj, asObject(resolved.properties));
      (merged.required as string[]).push(...((resolved.required as string[]) ?? []));
    }
    return schemaErrors(spec, merged, value, path);
  }
  if (Array.isArray(schema.anyOf)) {
    const fits = schema.anyOf.some(
      (branch) => schemaErrors(spec, asObject(branch), value, path).length === 0,
    );
    return fits ? [] : [`${path}: fits no anyOf branch`];
  }
  return null;
}

function objectErrors(spec: Obj, schema: Obj, object: Obj, path: string): string[] {
  const errors: string[] = [];
  const properties = asObject(schema.properties);
  for (const key of (schema.required as string[]) ?? []) {
    if (!(key in object)) errors.push(`${path}.${key}: required but missing`);
  }
  for (const [key, entry] of Object.entries(object)) {
    if (key in properties) {
      errors.push(...schemaErrors(spec, asObject(properties[key]), entry, `${path}.${key}`));
    } else if (Object.keys(properties).length && !schema.additionalProperties) {
      errors.push(`${path}.${key}: not in the spec`);
    } else if (typeof schema.additionalProperties === "object") {
      errors.push(
        ...schemaErrors(spec, asObject(schema.additionalProperties), entry, `${path}.${key}`),
      );
    }
  }
  return errors;
}

function resolve(spec: Obj, schema: Obj): Obj {
  if (typeof schema.$ref !== "string") return schema;
  const name = schema.$ref.split("/").pop() ?? "";
  return asObject(asObject(asObject(spec.components).schemas)[name]);
}

/** The JSON schema one operation documents for one status. */
export function documentedSchema(spec: Obj, method: string, path: string, status: number): Obj {
  const operation = asObject(asObject(asObject(spec.paths)[path])[method.toLowerCase()]);
  let response = asObject(asObject(operation.responses)[String(status)]);
  if (typeof response.$ref === "string") {
    const name = response.$ref.split("/").pop() ?? "";
    response = asObject(asObject(asObject(spec.components).responses)[name]);
  }
  return asObject(asObject(asObject(response.content)["application/json"]).schema);
}

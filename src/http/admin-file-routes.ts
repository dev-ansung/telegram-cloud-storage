// Root-only admin file listing and metadata (TECHNICAL.md §10.4).
// A separate listing from GET /api/files on purpose: the cursor list
// limited tokens and the root page use stays backward compatible,
// while the dashboard gets real pages, server-side sort and filter,
// and deleted files. Full 12 scopes required, like token management.

import type { AdminSort, SortDir } from "../db/admin-files";
import { adminFilePage, fileMetadata } from "../storage/file-metadata";
import { badRequest } from "./errors";
import { type HandlerArgs, jsonResponse, requireRoot, routeParam } from "./route-helpers";

const SORTS: AdminSort[] = ["name", "size", "uploaded"];
const MAX_PAGE_SIZE = 100;

function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw badRequest(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function sortParams(url: URL): { sort: AdminSort; dir: SortDir } {
  const sort = url.searchParams.get("sort") ?? "uploaded";
  if (!(SORTS as string[]).includes(sort)) {
    throw badRequest("sort must be one of name, size, uploaded");
  }
  const dir = url.searchParams.get("dir") ?? "desc";
  if (dir !== "asc" && dir !== "desc") throw badRequest("dir must be asc or desc");
  return { sort: sort as AdminSort, dir };
}

export async function adminFilesRoute({ request, ctx, url }: HandlerArgs): Promise<Response> {
  await requireRoot(request, ctx);
  const page = intParam(url, "page", 1, 1, 1_000_000);
  const pageSize = intParam(url, "page_size", 25, 1, MAX_PAGE_SIZE);
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length > 200) throw badRequest("q must be at most 200 characters");
  // Exact owner ID, or "system" for NULL-owner telemetry archives;
  // absent or empty is every owner. An unknown ID matches no files.
  const ownerId = (url.searchParams.get("owner_id") ?? "").trim();
  if (ownerId.length > 128) throw badRequest("owner_id must be at most 128 characters");
  const deleted = url.searchParams.get("include_deleted");
  if (deleted !== null && deleted !== "0" && deleted !== "1") {
    throw badRequest("include_deleted must be 0 or 1");
  }
  return jsonResponse(
    await adminFilePage(ctx, {
      ...sortParams(url),
      query,
      includeDeleted: deleted === "1",
      ...(ownerId ? { ownerId } : {}),
      limit: pageSize,
      offset: (page - 1) * pageSize,
      page,
    }),
  );
}

export async function fileMetadataRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireRoot(request, ctx);
  return jsonResponse(await fileMetadata(ctx, routeParam(params, "id")));
}

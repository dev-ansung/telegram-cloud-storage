// Response headers for stored bytes (TECHNICAL.md §9, issue #8).
// Everything served here was uploaded by somebody: the MIME type is
// uploader-chosen and a signed link opens same-origin, so the headers
// are what keep a stored file a file and not a page on this origin.

import { contentDisposition } from "../http/errors";
import type { ByteRange } from "./range";

/** The slice of a download plan the headers need (download-service.ts). */
export interface FileResponsePlan {
  filename: string;
  mimeType: string;
  fileSize: number;
  range: ByteRange | null;
  contentLength: number;
  etag: string;
  forceDownload: boolean;
}

/**
 * Types a browser can run as a document on this origin: HTML, XHTML,
 * SVG, and XML generally (any `+xml` suffix, any `.../xml`). The MIME
 * type is uploader-chosen, so these are the types that need more than
 * nosniff. Everything else — video, audio, PDF, images, plain text —
 * is deliberately left alone: a sandbox CSP breaks Chrome media
 * playback and Range streaming, and nosniff already stops a browser
 * re-interpreting those bytes as HTML.
 */
function isScriptableType(mimeType: string): boolean {
  const mime = mimeType.toLowerCase().trim();
  return mime === "text/html" || mime.endsWith("+xml") || mime.endsWith("/xml");
}

export function downloadResponseHeaders(plan: FileResponsePlan): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": plan.mimeType,
    "Content-Length": String(plan.contentLength),
    "Accept-Ranges": "bytes",
    ETag: plan.etag,
    // Stored bytes are untrusted: never sniff them into another type,
    // and never leak a signed URL in a Referer.
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Disposition": contentDisposition(plan.filename, {
      mimeType: plan.mimeType,
      download: plan.forceDownload,
    }),
  };
  if (isScriptableType(plan.mimeType)) {
    // Opaque origin, no scripts: an uploaded page opened from a signed
    // link can render, but it cannot run or reach this origin's storage.
    headers["Content-Security-Policy"] = "sandbox";
  }
  if (plan.range) {
    headers["Content-Range"] = `bytes ${plan.range.start}-${plan.range.end}/${plan.fileSize}`;
  }
  return headers;
}

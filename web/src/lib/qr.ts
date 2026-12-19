// Local QR encoding (TECHNICAL.md §12.4). uqr is ~10 KB minified and
// runs in the page, so a bearer link never leaves the device to become
// a picture — no QR service, no image request, nothing in anyone's logs.

import { encode } from "uqr";

/**
 * The QR module matrix for exactly this string, quiet zone included.
 * Screen-to-camera needs contrast, not error correction, so level L
 * keeps a long signed URL as coarse (scannable) as possible.
 */
export function qrMatrix(text: string): boolean[][] {
  return encode(text, { ecc: "L", border: 2 }).data;
}

/** One SVG path for every dark module, in module units. */
export function qrPath(matrix: boolean[][]): string {
  const parts: string[] = [];
  matrix.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) parts.push(`M${x} ${y}h1v1h-1z`);
    });
  });
  return parts.join("");
}

// The QR in the share dialog decodes to the identical link (issue #13).
// jsQR is a test-only decoder: the page only ever encodes, locally.

import jsQR from "jsqr";
import { describe, expect, it } from "vitest";
import { qrMatrix, qrPath } from "../web/src/lib/qr";

/** Rasterize the module matrix the way a camera would see it. */
function decode(matrix: boolean[][]): string | null {
  const scale = 8;
  const size = matrix.length * scale;
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dark = matrix[Math.floor(y / scale)]?.[Math.floor(x / scale)] ?? false;
      const at = (y * size + x) * 4;
      pixels[at] = pixels[at + 1] = pixels[at + 2] = dark ? 0 : 255;
      pixels[at + 3] = 255;
    }
  }
  return jsQR(pixels, size, size)?.data ?? null;
}

describe("local QR sharing", () => {
  it("decodes to the identical signed download and request URLs", () => {
    const capability = `${"eyJleHAiOjE3NjYxODAwMDAsIm1ldGhvZHMiOlsiR0VUIiwiSEVBRCJd".repeat(2)}.${"a1B2-_".repeat(7)}`;
    for (const url of [
      `https://storage.example.com/transfer/downloads/upl_12345678-1234-1234-1234-123456789abc?token=${capability}`,
      `https://storage.example.com/request#${capability}`,
    ]) {
      expect(decode(qrMatrix(url))).toBe(url);
    }
  });

  it("draws one path covering exactly the dark modules", () => {
    const matrix = qrMatrix("https://storage.example.com/request#abc");
    const dark = matrix.flat().filter(Boolean).length;
    expect(qrPath(matrix).split("M").length - 1).toBe(dark);
  });
});

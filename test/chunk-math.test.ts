import { describe, expect, it } from "vitest";
import { expectedChunkSize, totalChunks } from "../src/storage/chunk-math";

const CHUNK = 16_777_216; // 16 MiB

describe("chunk math (TECHNICAL.md §6.2)", () => {
  it("counts one chunk for a file smaller than the chunk size", () => {
    expect(totalChunks(1, CHUNK)).toBe(1);
    expect(totalChunks(CHUNK - 1, CHUNK)).toBe(1);
    expect(expectedChunkSize(0, 100, CHUNK)).toBe(100);
  });

  it("counts an exact multiple with no partial final chunk", () => {
    expect(totalChunks(CHUNK * 3, CHUNK)).toBe(3);
    expect(expectedChunkSize(2, CHUNK * 3, CHUNK)).toBe(CHUNK);
  });

  it("counts a partial final chunk (README example: 100 MiB file)", () => {
    const size = 104_857_600;
    expect(totalChunks(size, CHUNK)).toBe(7);
    expect(expectedChunkSize(0, size, CHUNK)).toBe(CHUNK);
    expect(expectedChunkSize(6, size, CHUNK)).toBe(size - CHUNK * 6);
  });

  it("rejects non-positive sizes and out-of-range parts", () => {
    expect(() => totalChunks(0, CHUNK)).toThrow(RangeError);
    expect(() => totalChunks(-1, CHUNK)).toThrow(RangeError);
    expect(() => expectedChunkSize(7, 104_857_600, CHUNK)).toThrow(RangeError);
  });
});

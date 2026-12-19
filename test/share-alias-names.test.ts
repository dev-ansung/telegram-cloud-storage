// Alias name entropy and shape (issue #14, §12.5). The dictionary
// sizes are pinned on purpose: the 64-bit claim is arithmetic over
// these lists, so a package update that shrinks one must fail here,
// not quietly weaken every link minted after it.

import { describe, expect, it } from "vitest";
import {
  ALIAS_DICTIONARIES,
  ALIAS_ENTROPY,
  SUFFIX_ALPHABET,
  generateAlias,
  isAliasShape,
  normalizeCustomAlias,
  randomIndex,
} from "../src/storage/share-alias-names";

describe("generated alias entropy (§12.5)", () => {
  it("is at least 64 bits from the real filtered dictionaries", () => {
    // unique-names-generator 4.7.1, lowercase ASCII single tokens,
    // deduplicated: 1202 adjectives, 52 colors, 355 animals.
    expect(ALIAS_ENTROPY).toMatchObject({
      adjectives: 1202,
      colors: 52,
      animals: 355,
      suffixAlphabet: 31,
      suffixLength: 8,
    });
    const words = Math.log2(1202) + Math.log2(52) + Math.log2(355);
    expect(ALIAS_ENTROPY.bits).toBeCloseTo(words + 8 * Math.log2(31), 10);
    expect(words).toBeGreaterThan(24.4);
    expect(words).toBeLessThan(24.41);
    expect(ALIAS_ENTROPY.bits).toBeGreaterThanOrEqual(64);
    expect(ALIAS_ENTROPY.bits).toBeLessThan(64.1); // 64.04: sized, not padded
  });

  it("draws only from clean, deduplicated dictionaries", () => {
    for (const words of Object.values(ALIAS_DICTIONARIES)) {
      expect(new Set(words).size).toBe(words.length);
      for (const word of words) expect(word).toMatch(/^[a-z]+$/);
    }
    // No look-alikes in the suffix alphabet, no repeats.
    expect(SUFFIX_ALPHABET).not.toMatch(/[01ilo]/);
    expect(new Set(SUFFIX_ALPHABET).size).toBe(SUFFIX_ALPHABET.length);
  });

  it("generates adjective-color-animal plus a grouped suffix, always in shape", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const alias = generateAlias();
      expect(isAliasShape(alias)).toBe(true);
      const [adjective, color, animal, a, b] = alias.split("-");
      expect(ALIAS_DICTIONARIES.adjectives).toContain(adjective);
      expect(ALIAS_DICTIONARIES.colors).toContain(color);
      expect(ALIAS_DICTIONARIES.animals).toContain(animal);
      expect(`${a}${b}`).toHaveLength(8);
      for (const ch of `${a}${b}`) expect(SUFFIX_ALPHABET).toContain(ch);
      seen.add(alias);
    }
    expect(seen.size).toBe(500);
  });

  it("selects without modulo bias: the incomplete block is rejected", () => {
    // Size 3: 2^32 = 3 * 1431655765 + 1, so exactly one draw value
    // (4294967295) must be discarded rather than folded onto index 0.
    const draws = [4294967295, 4294967295, 5];
    let at = 0;
    const random = () => new Uint32Array([draws[at++] as number]);
    expect(randomIndex(3, random)).toBe(2);
    expect(at).toBe(3); // both biased draws were thrown away
    // Every accepted residue is reachable, boundaries included.
    for (const [draw, index] of [
      [0, 0],
      [1, 1],
      [2, 2],
      [4294967294, 2],
    ] as const) {
      expect(randomIndex(3, () => new Uint32Array([draw]))).toBe(index);
    }
    // A power of two rejects nothing.
    expect(randomIndex(32, () => new Uint32Array([4294967295]))).toBe(31);
  });

  it("covers the suffix alphabet roughly evenly (sanity, not a proof)", () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 4000; i++) {
      const suffix = generateAlias().split("-").slice(3).join("");
      for (const ch of suffix) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    expect(counts.size).toBe(31);
    const expected = (4000 * 8) / 31;
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(expected * 0.75);
      expect(count).toBeLessThan(expected * 1.25);
    }
  });
});

describe("custom alias validation (§12.5)", () => {
  it("normalizes case and surrounding space", () => {
    expect(normalizeCustomAlias("  Vacation-2026 ")).toBe("vacation-2026");
    expect(normalizeCustomAlias("abc")).toBe("abc");
    expect(normalizeCustomAlias("a".repeat(64))).toHaveLength(64);
  });

  it("refuses malformed and reserved names", () => {
    for (const bad of [
      "ab",
      "a".repeat(65),
      "-abc",
      "abc-",
      "a--b",
      "a_b",
      "a.b",
      "a/b",
      "a b",
      "café",
      "a%2fb",
      "",
      "---",
    ]) {
      expect(() => normalizeCustomAlias(bad), bad).toThrowError(/3-64/);
    }
    for (const reserved of ["api", "dashboard", "admin", "request", "mcp", "healthz", "API"]) {
      expect(() => normalizeCustomAlias(reserved), reserved).toThrowError(/reserved/);
    }
    expect(() => normalizeCustomAlias(42)).toThrowError(/string/);
    expect(() => normalizeCustomAlias(null)).toThrowError(/string/);
  });
});

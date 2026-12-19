// Alias names: generated entropy and custom-name validation
// (TECHNICAL.md §12.5, SECURITY.md).
//
// A generated alias is adjective-color-animal plus a grouped suffix,
// e.g. sleepy-blue-panda-k7m9-x2p8. The dictionaries are the
// off-the-shelf unique-names-generator lists (pinned; server-side
// only, tree-shaken to these three), filtered to lowercase ASCII
// single tokens and deduplicated before anything is counted — the
// entropy below is computed from the filtered sizes actually drawn
// from, never from the package's claims. Words are the memorable
// part and carry ~24 bits; the suffix is sized to bring the total to
// at least 64. That is a deliberate convenience mode, not a signed
// link: 96 bits does not fit in a name a person will type, so the
// control is 64 bits inside the link's existing short expiry, and
// signed links stay for anything sensitive.
//
// Selection is WebCrypto with rejection sampling: no modulo bias, no
// Math.random, and the package's own generator (seedable, Math.random
// by default) is never used — only its word lists.

import { adjectives, animals, colors } from "unique-names-generator";
import { badRequest } from "../http/errors";

/** Lowercase ASCII single tokens, deduplicated, in a stable order. */
function dictionary(words: string[]): string[] {
  return [...new Set(words.map((w) => w.toLowerCase()).filter((w) => /^[a-z]+$/.test(w)))];
}

export const ALIAS_DICTIONARIES = {
  adjectives: dictionary(adjectives),
  colors: dictionary(colors),
  animals: dictionary(animals),
};

/** 31 characters with the look-alikes removed: no 0/o, 1/i/l. */
export const SUFFIX_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
export const SUFFIX_LENGTH = 8;

/** Actual entropy of one generated alias, from the real sizes. The
 *  suite pins the sizes and the 64-bit floor, so a dictionary update
 *  that shrinks a list fails tests instead of quietly weakening links. */
export const ALIAS_ENTROPY = {
  adjectives: ALIAS_DICTIONARIES.adjectives.length,
  colors: ALIAS_DICTIONARIES.colors.length,
  animals: ALIAS_DICTIONARIES.animals.length,
  suffixAlphabet: SUFFIX_ALPHABET.length,
  suffixLength: SUFFIX_LENGTH,
  bits:
    Math.log2(ALIAS_DICTIONARIES.adjectives.length) +
    Math.log2(ALIAS_DICTIONARIES.colors.length) +
    Math.log2(ALIAS_DICTIONARIES.animals.length) +
    SUFFIX_LENGTH * Math.log2(SUFFIX_ALPHABET.length),
};

export type RandomWords = (count: number) => Uint32Array;

const cryptoWords: RandomWords = (count) => crypto.getRandomValues(new Uint32Array(count));

/**
 * Uniform index in [0, size) by rejection sampling: draws in the
 * incomplete final block of 2^32 are discarded, so every index has
 * exactly the same number of preimages. The random source is
 * injectable so the rejection path itself is testable.
 */
export function randomIndex(size: number, random: RandomWords = cryptoWords): number {
  const limit = Math.floor(2 ** 32 / size) * size;
  for (;;) {
    const draw = random(1)[0] as number;
    if (draw < limit) return draw % size;
  }
}

function pick(words: string[], random: RandomWords): string {
  return words[randomIndex(words.length, random)] as string;
}

/** One generated alias: words for the human, suffix for the entropy,
 *  grouped 4-4 because eight loose characters are where typing fails. */
export function generateAlias(random: RandomWords = cryptoWords): string {
  let suffix = "";
  for (let i = 0; i < SUFFIX_LENGTH; i++) {
    suffix += SUFFIX_ALPHABET[randomIndex(SUFFIX_ALPHABET.length, random)];
  }
  const words = [
    pick(ALIAS_DICTIONARIES.adjectives, random),
    pick(ALIAS_DICTIONARIES.colors, random),
    pick(ALIAS_DICTIONARIES.animals, random),
  ];
  return `${words.join("-")}-${suffix.slice(0, 4)}-${suffix.slice(4)}`;
}

/** Names this instance already means something by, plus the obvious
 *  future ones. Aliases live under /s/ and /u/, so none of these could
 *  shadow a route — they are refused so a link never looks official. */
export const RESERVED_ALIASES = new Set([
  "admin",
  "aliases",
  "api",
  "assets",
  "channels",
  "dashboard",
  "download",
  "downloads",
  "favicon",
  "files",
  "guest",
  "healthz",
  "login",
  "mcp",
  "request",
  "robots",
  "root",
  "settings",
  "share",
  "static",
  "telemetry",
  "tokens",
  "transfer",
  "upload",
  "uploads",
  "www",
]);

const ALIAS_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Is this even alias-shaped? The resolver's cheap first gate: a
 *  malformed name gets the same generic 404 as a missing one. */
export function isAliasShape(alias: string): boolean {
  return alias.length >= 3 && alias.length <= 64 && ALIAS_SHAPE.test(alias);
}

/**
 * Normalize and validate a custom name: lowercase ASCII letters,
 * digits, and single interior hyphens, 3–64 characters, not reserved.
 * Custom names exist for downloads only, behind an explicit public
 * opt-in (share-aliases.ts); this only decides the shape.
 */
export function normalizeCustomAlias(raw: unknown): string {
  if (typeof raw !== "string") throw badRequest("alias must be a string");
  const alias = raw.trim().toLowerCase();
  if (!isAliasShape(alias)) {
    throw badRequest(
      "alias must be 3-64 lowercase letters, digits, and single hyphens, with no leading or trailing hyphen",
    );
  }
  if (RESERVED_ALIASES.has(alias)) throw badRequest(`"${alias}" is reserved`);
  return alias;
}

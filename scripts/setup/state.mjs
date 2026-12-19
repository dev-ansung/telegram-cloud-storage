// Resume state: .setup/state.json plus an exclusive local lock.
//
// State is a hint, never authority — every run reconciles against
// Cloudflare, D1, Telegram, and the deployed API before mutating.
// It therefore holds only non-secret identifiers (account, Worker,
// D1, chat, bot, test upload) and phase hints. Raw secrets, signed
// URLs, and authorization headers must never land here; saveState
// refuses secret-shaped keys and values as a backstop.

import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SetupError } from "./redact.mjs";

export const STATE_VERSION = 1;

const SECRET_KEY = /token|secret|password|credential|authorization|master|signing/i;
const SECRET_VALUE = /\btcs_[A-Za-z0-9_-]{16,}\b|\b[0-9]{5,}:[A-Za-z0-9_-]{30,}\b|[?&]token=/;

function assertNoSecrets(value, path = "state") {
  if (typeof value === "string") {
    if (SECRET_VALUE.test(value)) throw new SetupError(`Refusing to save a secret in ${path}.`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoSecrets(item, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      // "testPayloadBase64" etc. are fine; a key naming a credential is not.
      if (SECRET_KEY.test(key)) throw new SetupError(`Refusing to save ${path}.${key}.`);
      assertNoSecrets(item, `${path}.${key}`);
    }
  }
}

export async function ensureSetupDir(setupDir) {
  await mkdir(setupDir, { recursive: true, mode: 0o700 });
}

/** Load state, or a fresh one. A corrupt/foreign file is an error, not a reset. */
export async function loadState(setupDir) {
  let raw;
  try {
    raw = await readFile(join(setupDir, "state.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { version: STATE_VERSION };
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SetupError(
      ".setup/state.json is not valid JSON. Fix or delete it (setup reconciles " +
        "remote resources either way), then rerun.",
    );
  }
  if (parsed?.version !== STATE_VERSION) {
    throw new SetupError(
      `.setup/state.json has schema version ${parsed?.version}, expected ${STATE_VERSION}. Delete it and rerun; remote resources are reconciled, never reset.`,
    );
  }
  return parsed;
}

/** Atomic write (temp file + rename), 0600 where the OS supports it. */
export async function saveState(setupDir, state) {
  assertNoSecrets(state);
  await ensureSetupDir(setupDir);
  const target = join(setupDir, "state.json");
  const temp = join(setupDir, `.state.json.${process.pid}.tmp`);
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, target);
}

/**
 * Exclusive lock so two setup runs cannot race the same resources.
 * A leftover lock is never broken silently: the caller asks the user
 * (stale-lock recovery is explicit) and retries with force.
 */
export async function acquireLock(setupDir, { force = false } = {}) {
  await ensureSetupDir(setupDir);
  const lockPath = join(setupDir, "lock");
  if (force) await rm(lockPath, { force: true });
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  await handle.writeFile(`${process.pid}\n`);
  await handle.close();
  let released = false;
  return async () => {
    if (!released) {
      released = true;
      await rm(lockPath, { force: true });
    }
  };
}

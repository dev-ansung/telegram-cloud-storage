// Credential preparation: generate only what is provably safe to
// generate, ask for backed-up values otherwise, never rotate.
//
// Rules (a correction to "fresh Worker ⇒ generate everything": a
// deleted Worker can sit on a database full of encrypted credentials):
// - A secret name already on the Worker is preserved untouched. Its
//   value is unknowable and unneeded.
// - MASTER_ENCRYPTION_KEY is generated only when D1 holds no encrypted
//   data (bot credentials, telemetry archives). Otherwise the original
//   backed-up key is required; a new one would orphan that data.
// - SIGNING_SECRET may be generated when missing — the cost is only
//   that previously signed links stop working, and the user is told.
// - The admin token is generated only when tok_admin is absent. When
//   present, the existing token is asked for and verified by hash
//   against D1 before anything is deployed.
// Generated values are shown once, after a warning, and setup waits
// for an explicit BACKED UP acknowledgement. Nothing is written to
// disk; values live in memory and in the redaction set.

import { createHash } from "node:crypto";
import { SetupError } from "./redact.mjs";

export const MASTER_KEY = "MASTER_ENCRYPTION_KEY";
export const SIGNING_SECRET = "SIGNING_SECRET";

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function validMasterKey(value) {
  try {
    return Buffer.from(value.trim(), "base64").length === 32;
  } catch {
    return false;
  }
}

async function askBackedUpMasterKey(ctx) {
  ctx.ui.log(
    "This database already holds encrypted bot credentials or telemetry " +
      "archives, but the Worker has no MASTER_ENCRYPTION_KEY. Only the " +
      "original key can read that data; setup will not invent a new one.",
  );
  for (;;) {
    const value = await ctx.ui.secret("Backed-up MASTER_ENCRYPTION_KEY (hidden):");
    if (!value) throw new SetupError("No master key given. Nothing was changed.");
    if (validMasterKey(value)) return value.trim();
    ctx.ui.log("That is not base64 of exactly 32 bytes. Try again.");
  }
}

async function askExistingAdminToken(ctx, adminRow) {
  ctx.ui.log("An admin token (tok_admin) already exists; setup will never replace it.");
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = await ctx.ui.secret("Existing admin token (hidden):");
    if (value && sha256Hex(value) === adminRow.token_hash) return value;
    ctx.ui.log("That token does not match tok_admin in the database.");
  }
  throw new SetupError(
    "Could not verify the existing admin token. If it is lost, follow the " +
      "explicit recovery procedure in the setup guide (it needs operator " +
      "confirmation in D1) — setup does not overwrite tok_admin.",
  );
}

async function showGenerated(ctx, generated) {
  ctx.ui.log(
    "\nSetup generated credentials for this instance. They are about to be " +
      "shown once, in this terminal only. Check nobody can see your screen, " +
      "and remember terminal scrollback keeps them.",
  );
  if (!(await ctx.ui.confirm("Show them now?", { defaultValue: true }))) {
    throw new SetupError("Stopped before showing credentials. Nothing was deployed with them.");
  }
  for (const [label, value] of generated) ctx.ui.log(`  ${label}: ${value}`);
  ctx.ui.log(
    "\nBack up these credentials in your password manager now. The master " +
      "key is required to recover stored bot credentials and telemetry " +
      "archives. Changing the signing secret invalidates existing signed " +
      "links. The admin token grants full instance access. Do not paste " +
      "these into chat, issue trackers, or logs. Setup will not save " +
      "plaintext credentials to disk.",
  );
  for (;;) {
    const answer = await ctx.ui.ask("Type BACKED UP to continue:");
    if (answer === "BACKED UP") return;
    ctx.ui.log("Setup waits until you type exactly: BACKED UP");
  }
}

/**
 * Decide every credential this run needs.
 * `secretNames` is what the Worker already has ([] when it does not
 * exist yet), `hasEncryptedData` comes from D1, `adminRow` is the
 * tok_admin row or null. Returns { toPut: {NAME: value}, adminToken }.
 */
export async function resolveCredentials(ctx, { secretNames, hasEncryptedData, adminRow }) {
  const toPut = {};
  const generated = [];
  if (!secretNames.includes(MASTER_KEY)) {
    if (hasEncryptedData) {
      toPut[MASTER_KEY] = await askBackedUpMasterKey(ctx);
    } else {
      toPut[MASTER_KEY] = ctx.random(32).toString("base64");
      generated.push([MASTER_KEY, toPut[MASTER_KEY]]);
    }
  }
  if (!secretNames.includes(SIGNING_SECRET)) {
    toPut[SIGNING_SECRET] = ctx.random(48).toString("base64");
    generated.push([SIGNING_SECRET, toPut[SIGNING_SECRET]]);
    if (hasEncryptedData) ctx.ui.log("Note: a new signing secret invalidates old signed links.");
  }
  let adminToken;
  if (adminRow) {
    if (adminRow.revoked_at) {
      throw new SetupError(
        "tok_admin exists but is revoked. Use the recovery procedure in the " +
          "setup guide; setup does not silently un-revoke or replace it.",
      );
    }
    adminToken = await askExistingAdminToken(ctx, adminRow);
  } else {
    adminToken = `tcs_${ctx.random(32).toString("base64url")}`;
    generated.push(["ADMIN_TOKEN", adminToken]);
  }
  for (const value of [...Object.values(toPut), adminToken]) ctx.secrets.add(value);
  if (generated.length > 0) await showGenerated(ctx, generated);
  return { toPut, adminToken };
}

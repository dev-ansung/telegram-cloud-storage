// The guest upload page (/request, TECHNICAL.md §12.4). Vanilla on
// purpose: a stranger's phone should not download React to send one
// file. It reuses the one part scheduler (lib/upload-parts) and nothing
// else from the signed-in pages.
//
// The invitation arrives in the URL fragment, which browsers never send
// to the server. It is read once, stripped from the address bar, kept
// in sessionStorage so a reload still works, and sent only in a POST
// body. The guest secret — what binds a retry to this browser — is
// generated here and kept in localStorage under the invitation ID, so
// reopening the original link in this browser resumes, while the same
// link in another browser is refused by the server.

import { guestSecret } from "./lib/guest-secret";
import { type AcceptedPartDigest, resumeMismatch } from "./lib/resume-verify";
import { uploadParts } from "./lib/upload-parts";

interface Claims {
  sub: string;
  exp?: number;
  max_size?: number;
}

interface Session {
  upload_id: string;
  upload_url: string | null;
  guest_capability: string;
  status: string;
  chunk_size: number;
  total_chunks: number;
  uploaded_chunks: number[];
  missing_chunks: number[];
  accepted_parts: AcceptedPartDigest[];
  part_assignments: Array<{ part_number: number; channel_id: string }>;
}

const el = (id: string) => document.getElementById(id) as HTMLElement;
const fileInput = el("file") as HTMLInputElement;
const uploadButton = el("upload") as HTMLButtonElement;

function fmtBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Unverified claims, for display and the storage key only. The server
 *  verifies the signature; nothing here is trusted. */
function claimsOf(invitation: string): Claims | null {
  try {
    const payload = invitation.split(".")[0] ?? "";
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as Claims;
    return typeof claims.sub === "string" ? claims : null;
  } catch {
    return null;
  }
}

function invitationFromPage(): string {
  const fragment = location.hash.slice(1);
  if (fragment) {
    try {
      sessionStorage.setItem("tcs-guest-invitation", fragment);
    } catch {
      // Blocked storage: this page load still has the link; the secret
      // check refuses before consuming it if storage stays blocked.
    }
    history.replaceState(null, "", location.pathname);
    return fragment;
  }
  try {
    return sessionStorage.getItem("tcs-guest-invitation") ?? "";
  } catch {
    return "";
  }
}

async function call<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const body = (await res.json().catch(() => ({}))) as {
    error?: { message?: string };
  } & T;
  if (!res.ok) throw new Error(body.error?.message ?? `Request failed (${res.status})`);
  return body;
}

function showError(message: string): void {
  const box = el("error");
  box.textContent = message;
  box.hidden = false;
}

function showDone(filename: string): void {
  el("send").hidden = true;
  el("done").hidden = false;
  el("doneLabel").textContent = `${filename} was delivered. You can close this page.`;
}

function setProgress(done: number, total: number): void {
  el("progressBox").hidden = false;
  const percent = total === 0 ? 100 : Math.round((done / total) * 100);
  (el("bar") as HTMLProgressElement).value = percent;
  el("status").textContent =
    done >= total ? "Finishing…" : `Uploading — ${percent}% (${done} of ${total} parts)`;
}

async function send(invitation: string, claims: Claims, file: File): Promise<void> {
  // Redeem, or recover: the same call resumes an interrupted upload,
  // because the server returns the session with its missing parts.
  const session = await call<Session>("/api/guest/redeem", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      invitation,
      guest_secret: guestSecret(
        localStorage,
        claims.sub,
        claims.exp ? claims.exp * 1000 : undefined,
      ),
      filename: file.name,
      ...(file.type ? { mime_type: file.type } : {}),
      size: file.size,
    }),
  });
  // Resume integrity (§8.5): parts already accepted must match the
  // file in hand before any missing part is sent — and before a
  // completed upload is reported as this file delivered.
  if (session.accepted_parts?.length) el("status").textContent = "Checking the file…";
  const mismatch = await resumeMismatch(file, session);
  if (mismatch) throw new Error(mismatch);
  if (session.status === "completed") return showDone(file.name);
  if (!session.upload_url) {
    throw new Error("This upload is closed. Ask for a new link.");
  }
  const capability = new URL(session.upload_url).searchParams.get("token") ?? "";
  await uploadParts(
    file,
    {
      uploadId: session.upload_id,
      chunkSize: session.chunk_size,
      totalParts: session.total_chunks,
      parts: session.missing_chunks,
      capability,
      assignments: new Map(session.part_assignments.map((a) => [a.part_number, a.channel_id])),
    },
    new AbortController(),
    setProgress,
  );
  await call(`/api/guest/uploads/${encodeURIComponent(session.upload_id)}/complete`, {
    method: "POST",
    headers: { "X-Guest-Capability": session.guest_capability },
  });
  showDone(file.name);
}

function main(): void {
  const invitation = invitationFromPage();
  const claims = claimsOf(invitation);
  if (!claims) {
    el("send").hidden = true;
    el("dead").hidden = false;
    return;
  }
  if (claims.max_size) {
    el("hint").textContent = `One file, up to ${fmtBytes(claims.max_size)}. No account needed.`;
  }
  let running = false;
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    el("error").hidden = true;
    if (!file) return;
    el("pickLabel").textContent = file.name;
    el("pickHint").textContent = `${fmtBytes(file.size)} — tap to pick a different file`;
    uploadButton.disabled = running;
    uploadButton.textContent = "Upload";
  });
  uploadButton.addEventListener("click", () => {
    const file = fileInput.files?.[0];
    if (!file || running) return;
    if (file.size === 0) return showError("That file is empty. Pick another one.");
    if (claims.max_size && file.size > claims.max_size) {
      return showError(
        `That file is ${fmtBytes(file.size)}; this link accepts up to ${fmtBytes(claims.max_size)}.`,
      );
    }
    running = true;
    uploadButton.disabled = true;
    fileInput.disabled = true;
    el("error").hidden = true;
    setProgress(0, 1);
    el("status").textContent = "Starting…";
    send(invitation, claims, file).catch((error: unknown) => {
      // Parts already accepted stay accepted; trying again resumes.
      running = false;
      uploadButton.disabled = false;
      fileInput.disabled = false;
      uploadButton.textContent = "Try again";
      showError(error instanceof Error ? error.message : String(error));
    });
  });
}

main();

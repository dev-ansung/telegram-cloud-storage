// Fail `npm run check` when a committed page HTML is stale.
// Rebuilds every web app (dashboard, root page, guest page), regenerates each
// embedded HTML module to a temp file, and compares byte-for-byte with
// the committed src/http/*-html.ts. Run `npm run build:web` from the
// repo root to refresh the committed files.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "web");

const pages = [
  {
    name: "dashboard",
    build: ["--prefix", webDir, "run", "build"],
    committed: join(root, "src", "http", "admin-html.ts"),
    html: join(webDir, "dist", "index.html"),
    exportName: "ADMIN_HTML",
  },
  {
    name: "root page",
    build: ["--prefix", webDir, "run", "vite:root"],
    committed: join(root, "src", "http", "root-html.ts"),
    html: join(webDir, "dist-root", "root.html"),
    exportName: "ROOT_HTML",
  },
  {
    name: "guest page",
    build: ["--prefix", webDir, "run", "vite:guest"],
    committed: join(root, "src", "http", "guest-html.ts"),
    html: join(webDir, "dist-guest", "guest.html"),
    exportName: "GUEST_HTML",
  },
];

for (const page of pages) {
  execFileSync("npm", page.build, { stdio: "inherit" });
  const candidate = join(tmpdir(), `${page.exportName.toLowerCase()}-${process.pid}.ts`);
  execFileSync(
    "node",
    [join(webDir, "scripts", "build-admin-html.mjs"), candidate, page.html, page.exportName],
    { stdio: "inherit" },
  );
  if (readFileSync(page.committed, "utf8") !== readFileSync(candidate, "utf8")) {
    console.error(
      `STALE: ${page.committed} does not match the web/ source. Run npm run build:web and commit.`,
    );
    process.exit(1);
  }
  console.log(`web ${page.name} is fresh: ${page.committed} matches web/ source.`);
}

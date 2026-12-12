// Fail `npm run check` when the committed dashboard HTML is stale.
// Rebuilds the web app, regenerates admin-html.ts to a temp file, and
// compares it byte-for-byte with the committed src/http/admin-html.ts.
// Run `npm run build:web` from the repo root to refresh the committed file.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "web");
const committed = join(root, "src", "http", "admin-html.ts");
const candidate = join(tmpdir(), `admin-html-${process.pid}.ts`);

execFileSync("npm", ["--prefix", webDir, "run", "build"], { stdio: "inherit" });
execFileSync("node", [join(webDir, "scripts", "build-admin-html.mjs"), candidate], {
  stdio: "inherit",
});

const a = readFileSync(committed, "utf8");
const b = readFileSync(candidate, "utf8");
if (a !== b) {
  console.error(
    "STALE: src/http/admin-html.ts does not match the web/ source. " +
      "Run `npm run build:web` from the repo root and commit the result.",
  );
  process.exit(1);
}
console.log("web dashboard is fresh: src/http/admin-html.ts matches web/ source.");

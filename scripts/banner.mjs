// Render the README hero banner (docs/banner.png) from hand-designed
// HTML/CSS, so the typography is crisp and every claim on it is true.
//
// The motif is the actual design: one file, split into 16 MiB chunks,
// striped round-robin across a pool of bots into one private channel.
// A dark card with transparent rounded corners reads the same in GitHub
// light and dark mode, on the web and in the mobile app.
//
// Playwright and Inter are deliberately not repo dependencies. To run:
//   npm i --no-save playwright-core @fontsource-variable/inter
//   (plus a Chromium it can launch, e.g. npx playwright-core install chromium)
//   node scripts/banner.mjs
// CHROMIUM_PATH overrides the browser executable if needed.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

let fontFace = "";
try {
  const woff2 = require.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2");
  const data = readFileSync(woff2).toString("base64");
  fontFace = `@font-face {
    font-family: Inter;
    src: url(data:font/woff2;base64,${data}) format("woff2");
    font-weight: 100 900;
  }`;
} catch {
  // Fall back to the system sans; layout has room for either.
}

// Four bot lanes inside the channel. Chunk numbers run down the lanes
// first, the way round-robin striping actually places them.
const LANE_Y = [118, 176, 234, 292];
const TILE_X = [902, 976, 1050, 1124];
const BLUE = "#229ed9";

function tile(x, y, n, fade) {
  // One outlined tile: a chunk already stored, reused not re-sent.
  const reused = n === 10;
  const rect = reused
    ? `fill="none" stroke="${BLUE}" stroke-width="1.5" stroke-dasharray="4 3"`
    : `fill="${BLUE}" fill-opacity="${fade.toFixed(2)}"`;
  return `
    <g>
      <rect x="${x}" y="${y - 15}" width="64" height="30" rx="7" ${rect}/>
      <text x="${x + 32}" y="${y + 4}" text-anchor="middle" class="chunk"
        fill="${reused ? BLUE : "#ffffff"}">${String(n).padStart(2, "0")}</text>
    </g>`;
}

function tiles() {
  return LANE_Y.flatMap((y, lane) =>
    TILE_X.map((x, col) => tile(x, y, col * 4 + lane + 1, 1 - col * 0.16 - lane * 0.04)),
  ).join("");
}

function lanes() {
  return LANE_Y.map(
    (y, lane) => `
      <path d="M 716 205 C 770 205, 780 ${y}, 826 ${y}" fill="none"
        stroke="#3f3f46" stroke-width="1.5"/>
      <circle cx="848" cy="${y}" r="15" fill="#18181b" stroke="#3f3f46" stroke-width="1.5"/>
      <circle cx="848" cy="${y}" r="4" fill="${BLUE}"/>
      <text x="848" y="${y + 32}" text-anchor="middle" class="bot">bot ${lane + 1}</text>`,
  ).join("");
}

const html = `<!doctype html>
<style>
  ${fontFace}
  * { box-sizing: border-box; margin: 0; }
  body { background: transparent; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
  #banner {
    position: relative; width: 1280px; height: 400px; overflow: hidden;
    border-radius: 24px; border: 1px solid #27272a;
    background:
      radial-gradient(560px 320px at 88% -10%, rgba(34,158,217,.22), transparent 65%),
      radial-gradient(420px 260px at 4% 112%, rgba(34,158,217,.10), transparent 65%),
      linear-gradient(135deg, #101013 0%, #09090b 55%, #0c0e11 100%);
    color: #fafafa;
  }
  #dots {
    position: absolute; inset: 0;
    background-image: radial-gradient(rgba(255,255,255,.055) 1px, transparent 1px);
    background-size: 26px 26px;
    mask-image: linear-gradient(90deg, transparent 30%, black 72%);
  }
  #copy { position: absolute; left: 68px; top: 0; height: 100%; width: 580px;
    display: flex; flex-direction: column; justify-content: center; }
  #eyebrow { display: flex; align-items: center; gap: 10px; color: ${BLUE};
    font-size: 13px; font-weight: 700; letter-spacing: .18em; }
  #eyebrow::before { content: ""; width: 26px; height: 2px; background: ${BLUE}; border-radius: 2px; }
  h1 { margin-top: 20px; font-size: 58px; line-height: 1.04; font-weight: 760; letter-spacing: -.025em; }
  h1 .blue { color: ${BLUE}; }
  #tagline { margin-top: 20px; font-size: 19.5px; line-height: 1.5; color: #a1a1aa; width: 520px; }
  #tagline strong { color: #e4e4e7; font-weight: 600; }
  #chips { margin-top: 28px; display: flex; gap: 8px; }
  .chip { padding: 6px 12px; border: 1px solid #2c2c31; border-radius: 999px;
    background: rgba(255,255,255,.03); color: #d4d4d8; font-size: 13px; font-weight: 550; }
  svg { position: absolute; inset: 0; }
  .chunk { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 12px; font-weight: 600; letter-spacing: .06em; }
  .bot { font-size: 10.5px; font-weight: 550; fill: #71717a; letter-spacing: .04em; }
  .label { font-size: 11px; font-weight: 700; fill: #8b8b94; letter-spacing: .16em; }
  .file-label { font-size: 11.5px; font-weight: 550; fill: #8b8b94; }
</style>
<div id="banner">
  <div id="dots"></div>
  <svg width="1280" height="400" viewBox="0 0 1280 400">
    <!-- one private channel -->
    <rect x="800" y="52" width="420" height="296" rx="20"
      fill="rgba(255,255,255,.022)" stroke="#2c2c31" stroke-width="1.5"/>
    <text x="828" y="84" class="label">ONE PRIVATE CHANNEL</text>
    <text x="1192" y="84" text-anchor="end" class="label" fill="#52525b">16 MiB CHUNKS</text>
    ${lanes()}
    ${tiles()}
    <!-- the file -->
    <g>
      <path d="M 664 164 h 34 l 18 18 v 56 a 8 8 0 0 1 -8 8 h -44 a 8 8 0 0 1 -8 -8 v -66 a 8 8 0 0 1 8 -8 z"
        fill="#18181b" stroke="#45454d" stroke-width="1.5"/>
      <path d="M 698 164 v 14 a 4 4 0 0 0 4 4 h 14" fill="none" stroke="#45454d" stroke-width="1.5"/>
      <rect x="670" y="198" width="32" height="4" rx="2" fill="#3f3f46"/>
      <rect x="670" y="210" width="24" height="4" rx="2" fill="#3f3f46"/>
      <rect x="670" y="222" width="28" height="4" rx="2" fill="${BLUE}" fill-opacity=".8"/>
      <text x="686" y="272" text-anchor="middle" class="file-label">your file</text>
    </g>
  </svg>
  <div id="copy">
    <div id="eyebrow">SELF-HOSTED FILE STORAGE</div>
    <h1>Telegram<br/>Cloud <span class="blue">Storage</span></h1>
    <p id="tagline">Telegram is the <strong>only file-content backend</strong> —
      chunks striped across a bot pool. No R2, no S3.</p>
    <div id="chips">
      <span class="chip">Cloudflare Worker</span>
      <span class="chip">D1 metadata</span>
      <span class="chip">REST + MCP</span>
      <span class="chip">MIT</span>
    </div>
  </div>
</div>`;

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
const page = await browser.newPage({
  viewport: { width: 1280, height: 400 },
  deviceScaleFactor: 2,
});
await page.setContent(html);
await page.evaluate(() => document.fonts.ready);
const out = resolve(root, "docs/banner.png");
await page.locator("#banner").screenshot({ path: out, omitBackground: true });
console.log("banner.png  1280x400 @2x");
await browser.close();

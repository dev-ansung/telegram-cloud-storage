// Render the README hero banner (docs/banner.png) from hand-designed
// HTML/CSS, so the typography is crisp and every claim on it is true.
//
// The motif is the actual design: 16 MiB chunks
// striped round-robin across a pool of bots into one private channel.
// Narrow (960px) with a large tagline so title + pitch stay legible
// when GitHub scales it to a phone; the motif becomes texture there.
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
const LANE_Y = [112, 164, 216, 268];
const TILE_X = [700, 774, 848];
const BLUE = "#229ed9";

function tile(x, y, n, fade) {
  // One outlined tile: a chunk already stored, reused not re-sent.
  const reused = n === 7;
  const rect = reused
    ? `fill="none" stroke="${BLUE}" stroke-width="1.5" stroke-dasharray="4 3"`
    : `fill="${BLUE}" fill-opacity="${fade.toFixed(2)}"`;
  return `
    <g>
      <rect x="${x}" y="${y - 16}" width="60" height="32" rx="7" ${rect}/>
    </g>`;
}

function tiles() {
  return LANE_Y.flatMap((y) =>
    TILE_X.map((x, col) => tile(x, y, col * 4 + lane + 1, 1 - col * 0.16 - lane * 0.04)),
  ).join("");
}

function lanes() {
  return LANE_Y.map(
    (y) => `
      <circle cx="662" cy="${y}" r="14" fill="#18181b" stroke="#3f3f46" stroke-width="1.5"/>
      <circle cx="662" cy="${y}" r="4" fill="${BLUE}"/>`,
  ).join("");
}

const html = `<!doctype html>
<style>
  ${fontFace}
  * { box-sizing: border-box; margin: 0; }
  body { background: transparent; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
  #banner {
    position: relative; width: 960px; height: 360px; overflow: hidden;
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
  #copy { position: absolute; left: 52px; top: 0; height: 100%; width: 490px;
    display: flex; flex-direction: column; justify-content: center; }
  #eyebrow { display: flex; align-items: center; gap: 10px; color: ${BLUE};
    font-size: 13px; font-weight: 700; letter-spacing: .18em; }
  #eyebrow::before { content: ""; width: 26px; height: 2px; background: ${BLUE}; border-radius: 2px; }
  h1 { margin-top: 20px; font-size: 56px; line-height: 1.04; font-weight: 760; letter-spacing: -.025em; }
  h1 .blue { color: ${BLUE}; }
  #tagline { margin-top: 22px; font-size: 25px; line-height: 1.35; color: #d4d4d8; width: 470px; font-weight: 550; }
  #sub { margin-top: 18px; font-size: 15px; color: #8b8b94; letter-spacing: .02em; }
  #tagline strong { color: #e4e4e7; font-weight: 600; }
  svg { position: absolute; inset: 0; }
  .chunk { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 12px; font-weight: 600; letter-spacing: .06em; }
  .bot { font-size: 10.5px; font-weight: 550; fill: #71717a; letter-spacing: .04em; }
  .label { font-size: 11px; font-weight: 700; fill: #8b8b94; letter-spacing: .16em; }
  .file-label { font-size: 11.5px; font-weight: 550; fill: #8b8b94; }
</style>
<div id="banner">
  <div id="dots"></div>
  <svg width="960" height="360" viewBox="0 0 960 360">
    <!-- one private channel -->
    <rect x="612" y="42" width="316" height="276" rx="20"
      fill="rgba(255,255,255,.022)" stroke="#2c2c31" stroke-width="1.5"/>
    <text x="638" y="74" class="label">ONE PRIVATE CHANNEL</text>
    ${lanes()}
    ${tiles()}
  </svg>
  <div id="copy">
    <div id="eyebrow">SELF-HOSTED FILE STORAGE</div>
    <h1>Telegram<br/>Cloud <span class="blue">Storage</span></h1>
    <p id="tagline">Telegram is the <strong>only backend</strong>.<br/>No R2, no S3.</p>
    <p id="sub">Bot API only · Cloudflare Worker + D1 · REST + MCP · MIT</p>
  </div>
</div>`;

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
const page = await browser.newPage({
  viewport: { width: 960, height: 360 },
  deviceScaleFactor: 2,
});
await page.setContent(html);
await page.evaluate(() => document.fonts.ready);
const out = resolve(root, "docs/banner.png");
await page.locator("#banner").screenshot({ path: out, omitBackground: true });
console.log("banner.png  960x360 @2x");
await browser.close();

// Render docs/diagrams/*.svg to same-name PNGs at 2x.
//
// The SVGs are the editable sources; the PNGs are what the docs embed,
// because inline Mermaid does not render in the GitHub mobile app and
// a pre-rendered light card reads the same in GitHub light and dark
// mode. Diagrams are designed ~420px wide so text stays legible when
// a phone shrinks them to its column — see
// docs/diagrams/visual-guidelines.md before editing one.
//
// Playwright is deliberately not a repo dependency. To run:
//   npm i --no-save playwright-core   (plus a Chromium it can launch,
//   e.g. npx playwright-core install chromium)
//   node scripts/diagrams.mjs            (all diagrams)
//   node scripts/diagrams.mjs failover   (just one, by name)
// CHROMIUM_PATH overrides the browser executable if needed.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../docs/diagrams");
const wanted = process.argv.slice(2);
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".svg"))
  .filter((f) => wanted.length === 0 || wanted.includes(f.replace(/\.svg$/, "")))
  .sort();
if (files.length === 0) throw new Error(`no diagrams matched: ${wanted.join(", ")}`);

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--no-sandbox", "--force-color-profile=srgb"],
});
const context = await browser.newContext({ deviceScaleFactor: 2 });

for (const file of files) {
  const svg = readFileSync(resolve(dir, file), "utf8");
  const viewBox = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
  if (!viewBox) throw new Error(`${file}: expected viewBox="0 0 <w> <h>"`);
  const [width, height] = [Number(viewBox[1]), Number(viewBox[2])];
  if (/<script|href=|url\(http/i.test(svg)) {
    throw new Error(`${file}: diagrams must be self-contained (no scripts or external refs)`);
  }
  const page = await context.newPage();
  await page.setViewportSize({ width: width + 20, height: height + 20 });
  // Transparent page, so the card's rounded corners stay rounded on a
  // dark background instead of sitting in a white rectangle.
  const css = `*{margin:0}body{background:transparent}svg{display:block;width:${width}px;height:${height}px}`;
  await page.setContent(`<style>${css}</style>${svg}`);
  const png = file.replace(/\.svg$/, ".png");
  await page.locator("svg").screenshot({ path: resolve(dir, png), omitBackground: true });
  await page.close();
  console.log(`${png} ${width * 2}x${height * 2}`);
}

await browser.close();

// Pre-render docs/diagrams/*.mmd to PNGs for the README.
//
// GitHub's web UI renders ```mermaid fences with JavaScript, but the
// GitHub mobile app shows the raw code, so the README embeds images.
// Each diagram is baked onto a light card with transparent rounded
// corners, which reads the same in GitHub light and dark mode.
//
// Mermaid and Playwright are deliberately not repo dependencies. To run:
//   npm i --no-save mermaid playwright-core   (plus a Chromium it can
//   launch, e.g. npx playwright-core install chromium)
//   node scripts/diagrams.mjs
// CHROMIUM_PATH overrides the browser executable if needed.

import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = resolve(root, "docs/diagrams");
const mermaidJs = readFileSync(
  createRequire(import.meta.url).resolve("mermaid/dist/mermaid.min.js"),
  "utf8",
);

// Neutral zinc, matching the dashboard, instead of Mermaid's purple.
const CONFIG = {
  startOnLoad: false,
  theme: "base",
  flowchart: {
    nodeSpacing: 22,
    rankSpacing: 42,
    padding: 10,
    curve: "basis",
    useMaxWidth: false,
    wrappingWidth: 280,
  },
  themeVariables: {
    fontFamily: "Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
    fontSize: "15px",
    background: "#ffffff",
    primaryColor: "#f4f4f5",
    primaryBorderColor: "#a1a1aa",
    primaryTextColor: "#18181b",
    secondaryColor: "#f4f4f5",
    tertiaryColor: "#fafafa",
    lineColor: "#71717a",
    textColor: "#18181b",
    mainBkg: "#f4f4f5",
    nodeBorder: "#a1a1aa",
    clusterBkg: "#fafafa",
    clusterBorder: "#e4e4e7",
    edgeLabelBackground: "#ffffff",
    titleColor: "#52525b",
  },
};

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
const page = await browser.newPage({
  viewport: { width: 1400, height: 900 },
  deviceScaleFactor: 2,
});

for (const file of readdirSync(dir)
  .filter((f) => f.endsWith(".mmd"))
  .sort()) {
  const name = file.replace(/\.mmd$/, "");
  const source = readFileSync(resolve(dir, file), "utf8");
  await page.setContent(
    `<style>
       body { margin: 0; background: transparent; }
       #card {
         display: inline-block; background: #fff; border: 1px solid #e4e4e7;
         border-radius: 12px; padding: 20px 24px;
       }
       #card svg { display: block; }
     </style><div id="card"></div>`,
  );
  await page.addScriptTag({ content: mermaidJs });
  await page.evaluate(
    async ([config, text]) => {
      window.mermaid.initialize(config);
      const { svg } = await window.mermaid.render("diagram", text);
      document.getElementById("card").innerHTML = svg;
      // Mermaid caps the SVG with max-width; keep its natural size so
      // the PNG is crisp and the README does the scaling.
      const el = document.querySelector("#card svg");
      el.style.maxWidth = "none";
    },
    [CONFIG, source],
  );
  const out = resolve(dir, `${name}.png`);
  await page.locator("#card").screenshot({ path: out, omitBackground: true });
  const box = await page.locator("#card").boundingBox();
  console.log(`${name}.png  ${Math.round(box.width)}x${Math.round(box.height)} @2x`);
}

await browser.close();

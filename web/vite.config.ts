import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Two single-file builds, because the Worker serves self-contained HTML:
// the dashboard (index.html -> dist/) and the simple root page
// (root.html -> dist-root/, `vite build --mode root`). Separate builds,
// not one SPA switching on pathname, so opening / on a phone never
// downloads the charts, telemetry, or admin tabs.
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  resolve: {
    alias: { "@": new URL("./src", import.meta.url).pathname },
  },
  build: {
    // No separate asset files: everything is inlined by viteSingleFile.
    assetsInlineLimit: 100_000_000,
    chunkSizeWarningLimit: 1000,
    // The Worker script size limit matters — keep this small; see README.
    reportCompressedSize: true,
    ...(mode === "root" ? { outDir: "dist-root", rollupOptions: { input: "root.html" } } : {}),
  },
}));

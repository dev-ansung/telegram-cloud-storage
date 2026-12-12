import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Single-file build: the Worker serves one self-contained HTML file, so
// all JS and CSS must be inlined into dist/index.html.
export default defineConfig({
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
  },
});

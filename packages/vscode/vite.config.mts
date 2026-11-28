import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

// The webview is bundled into fixed file names so the extension can reference
// them from its HTML without a manifest.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": resolve(import.meta.dirname, "src/webview") },
  },
  build: {
    outDir: "dist/webview",
    emptyOutDir: true,
    cssCodeSplit: false,
    sourcemap: true,
    rollupOptions: {
      input: resolve(import.meta.dirname, "src/webview/main.tsx"),
      output: {
        entryFileNames: "index.js",
        assetFileNames: "index[extname]",
      },
    },
  },
});

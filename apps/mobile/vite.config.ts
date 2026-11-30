import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    target: "es2022", outDir: "dist", emptyOutDir: true, sourcemap: false,
    // Fonts are never inlined, matching the control page's font-src 'self' policy.
    assetsInlineLimit: (file: string) => /\.(?:woff2?|ttf|otf)$/i.test(file) ? false : undefined,
  },
});

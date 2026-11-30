import { defineConfig } from "vite";
import { resolve } from "node:path";

// This build is served by the desktop's private HTTPS host, never a second
// development HTTP origin. No service worker or persistent browser credentials.
export default defineConfig({
  base: "/",
  build: {
    target: "es2022",
    outDir: process.env.CHILI_DESKTOP_BUILD_ROOT
      ? resolve(process.env.CHILI_DESKTOP_BUILD_ROOT, "resources/control-web")
      : "dist",
    emptyOutDir: true,
    sourcemap: false,
    // Fonts are never inlined: the CSP allows font-src 'self', not data: URLs (KaTeX ships small fonts).
    assetsInlineLimit: (file: string) => /\.(?:woff2?|ttf|otf)$/i.test(file) ? false : undefined,
  },
});

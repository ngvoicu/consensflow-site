import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";

// A static site: every page is a file in dist/. The Worker (worker/index.ts) only answers page paths and retired paths.
export default defineConfig({
  site: "https://consensflow.ngvoicu.dev",
  output: "static",
  trailingSlash: "always",
  build: { format: "directory", inlineStylesheets: "never" },
  vite: {
    plugins: [tailwindcss()],
    // Keep small hoisted scripts and assets external so strict CSP (`script-src 'self'`) never blocks them.
    build: { assetsInlineLimit: 0 },
  },
});

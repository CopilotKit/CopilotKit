import { resolve } from "node:path";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        // Each entry is named after its source path, so the JS lands next to
        // the declarations vue-tsc emits for it.
        "generative-ui/index": resolve(__dirname, "src/generative-ui/index.ts"),
        "generative-ui-chart/index": resolve(
          __dirname,
          "src/generative-ui-chart/index.ts",
        ),
        "generative-ui-map/index": resolve(
          __dirname,
          "src/generative-ui-map/index.ts",
        ),
      },
      name: "CopilotKitVue",
      formats: ["es", "cjs"],
      fileName: (format, entryName) =>
        format === "es" ? `${entryName}.mjs` : `${entryName}.cjs`,
    },
    rollupOptions: {
      external: [
        "vue",
        "@ag-ui/client",
        "@ag-ui/core",
        // Keep core subpaths external so the MCP Apps bridge stays a dynamic import.
        /^@copilotkit\/core(\/.*)?$/,
        // Shared and its subpaths, such as `/generative-ui`.
        /^@copilotkit\/shared(\/.*)?$/,
        // The Inspector and its `/mount` subpath stay runtime imports.
        /^@copilotkit\/web-inspector(\/.*)?$/,
        // Keep @copilotkit/web-components (the Lit drawer element) + its subpaths
        // external. It's a runtime dependency loaded via the drawer wrapper's
        // client-only dynamic import; bundling it inline would ship a duplicate
        // element + a second copy of lit-html, which breaks Vite/Nuxt consumers
        // (duplicate top-level lit binding → "Identifier 'h' has already been
        // declared") and risks double custom-element registration.
        /^@copilotkit\/web-components(\/.*)?$/,
        /^zod(\/.*)?$/,
        // Optional peers of the generative UI icons and the chart and map
        // plugins. They load with a dynamic import(), so they stay imports.
        /^lucide(\/.*)?$/,
        /^chart\.js(\/.*)?$/,
        /^maplibre-gl(\/.*)?$/,
      ],
      output: {
        globals: { vue: "Vue" },
      },
    },
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
  },
});

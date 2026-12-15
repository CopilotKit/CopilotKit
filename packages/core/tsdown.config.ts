import { defineConfig } from "tsdown";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      "mcp-apps/activity": "src/mcp-apps/activity.ts",
      styles: "src/styles/index.ts",
      // The chat configuration store alone, without the rest of core, so an
      // Angular app can provide a chat configuration in its initial bundle.
      "chat-configuration": "src/chat/chat-configuration.ts",
      "generative-ui/index": "src/generative-ui/index.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    target: "es2022",
    outDir: "dist",
    external: ["rxjs"],
    checks: { pluginTimings: false },
    exports: {
      customExports: (exports) => ({
        ...exports,
        "./mcp-apps": {
          import: {
            types: "./dist/mcp-apps.d.mts",
            default: "./dist/mcp-apps.mjs",
          },
        },
        "./styles.css": "./dist/styles.css",
      }),
    },
  },
  {
    entry: ["src/index.ts"],
    format: ["umd"],
    globalName: "CopilotKitCore",
    sourcemap: true,
    target: "es2018",
    outDir: "dist",
    external: [
      "@copilotkit/shared",
      "@ag-ui/client",
      "@ag-ui/core",
      "rxjs",
      "zod",
    ],
    // Bundle websandbox so its dynamic import is inlined: a UMD script cannot
    // `import()` a bare specifier, and the ES2018 target has no `import()`.
    noExternal: ["@jetbrains/websandbox"],
    inlineOnly: ["@jetbrains/websandbox"],
    codeSplitting: false,
    checks: { pluginTimings: false },
    outputOptions(options) {
      options.entryFileNames = "[name].umd.js";
      options.globals = {
        "@copilotkit/shared": "CopilotKitShared",
        "@ag-ui/client": "AgUIClient",
        "@ag-ui/core": "AgUICore",
        rxjs: "rxjs",
        "rxjs/operators": "rxjs.operators",
        zod: "Zod",
      };
      return options;
    },
  },
  // ext-apps is ESM-only. Frontends import this entry when a widget mounts.
  {
    entry: { "mcp-apps": "src/mcp-apps/index.ts" },
    format: ["esm"],
    dts: true,
    sourcemap: true,
    target: "es2022",
    outDir: "dist",
    exports: false,
  },
  // React's script-tag build registers activities before loading the bridge.
  {
    entry: { "mcp-apps/activity": "src/mcp-apps/activity.ts" },
    format: ["umd"],
    globalName: "CopilotKitMcpAppsRendererActivity",
    sourcemap: true,
    target: "es2018",
    outDir: "dist",
    noExternal: ["@modelcontextprotocol/core"],
    inlineOnly: ["@modelcontextprotocol/core"],
    external: ["zod", "zod/v4"],
    codeSplitting: false,
    outputOptions(options) {
      options.entryFileNames = "[name].umd.js";
      options.globals = { zod: "Zod", "zod/v4": "Zod" };
      return options;
    },
  },
]);

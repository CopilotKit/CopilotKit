import { defineConfig } from "tsdown";

export default defineConfig([
  {
    // Node-only telemetry and event transforms have separate entries.
    // The browser-facing root must not re-export either (#4151).
    entry: [
      "src/index.ts",
      "src/telemetry/index.ts",
      "src/event-transforms/index.ts",
      "src/generative-ui/index.ts",
    ],
    format: ["esm", "cjs"],
    // Emit declarations in one pass so inferred type order stays stable.
    dts: { build: true },
    sourcemap: true,
    target: "es2022",
    outDir: "dist",
    unbundle: true,
    exports: true,
  },
  {
    entry: ["src/index.ts"],
    format: ["umd"],
    globalName: "CopilotKitShared",
    sourcemap: true,
    target: "es2018",
    outDir: "dist",
    external: [
      "zod",
      "graphql",
      "uuid",
      "@ag-ui/core",
      "@ag-ui/client",
      "partial-json",
    ],
    outputOptions(options) {
      options.entryFileNames = "[name].umd.js";
      options.globals = {
        zod: "Zod",
        graphql: "GraphQL",
        uuid: "UUID",
        "@ag-ui/core": "AgUICore",
        "@ag-ui/client": "AgUIClient",
        "@segment/analytics-node": "SegmentAnalyticsNode",
        "partial-json": "PartialJSON",
      };
      return options;
    },
  },
]);

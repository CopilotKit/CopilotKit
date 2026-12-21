import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";

const domDir = resolve(dirname(fileURLToPath(import.meta.url)), "src/dom");

const isInDom = (path: string) => path.startsWith(domDir + sep);

/**
 * The dom entry imports the engine through relative paths. This plugin turns
 * each of those imports into an import of the package root, so `dist/dom`
 * holds no second copy of the engine: one `SurfaceModel` class, one
 * `A2uiError` class, and `instanceof` works across both entries. It covers
 * the declaration files too, so a `SurfaceModel` from the root entry type
 * checks where the dom entry wants one.
 */
const engineFromPackageRoot = {
  name: "a2ui-engine-from-package-root",
  resolveId: {
    order: "pre" as const,
    handler(source: string, importer: string | undefined) {
      const isRelative = source.startsWith(".");
      if (!importer || !isRelative || !isInDom(importer)) return null;
      const target = resolve(dirname(importer), source);
      if (isInDom(target)) return null;
      return { id: "@copilotkit/a2ui", external: true };
    },
  },
};

// Each entry is an independent build in its own outDir. Only the root build
// cleans `dist/`.
const shared = {
  format: ["esm", "cjs"] as const,
  dts: true,
  sourcemap: true,
  target: "es2022",
  external: ["@copilotkit/a2ui"],
};

export default defineConfig([
  { ...shared, entry: { index: "src/index.ts" }, outDir: "dist", clean: true },
  {
    ...shared,
    entry: { index: "src/dom/index.ts" },
    outDir: "dist/dom",
    clean: false,
    // Through inputOptions, not plugins: it must run before the declaration
    // resolver, and also in the CommonJS declaration build.
    inputOptions(options) {
      options.plugins = [engineFromPackageRoot, options.plugins];
    },
  },
]);

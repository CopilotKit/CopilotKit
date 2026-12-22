import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "src");
const domDir = resolve(srcDir, "dom");
const reactDir = resolve(srcDir, "react");
const reactCatalogDir = resolve(srcDir, "react-catalog");

const isIn = (dir: string, path: string) => path.startsWith(dir + sep);

/**
 * The dom, react and react-catalog entries import the rest of the package through relative
 * paths. This plugin turns each import that leaves the entry's folder into
 * an import of the package itself (`@copilotkit/a2ui` for the engine,
 * `@copilotkit/a2ui/dom` for the renderer), so no entry holds a second copy
 * of another: one `SurfaceModel` class, one `A2uiError` class, and
 * `instanceof` works across entries. It covers the declaration files too.
 */
function importSiblingsFromPackage(entryDir: string) {
  return {
    name: "a2ui-siblings-from-package",
    resolveId: {
      order: "pre" as const,
      handler(source: string, importer: string | undefined) {
        const isRelative = source.startsWith(".");
        if (!importer || !isRelative || !isIn(entryDir, importer)) return null;
        const target = resolve(dirname(importer), source);
        if (isIn(entryDir, target)) return null;
        const id = isIn(domDir, target)
          ? "@copilotkit/a2ui/dom"
          : "@copilotkit/a2ui";
        return { id, external: true };
      },
    },
  };
}

// Each entry is an independent build in its own outDir. Only the root build
// cleans `dist/`.
const shared = {
  format: ["esm", "cjs"] as const,
  dts: true,
  sourcemap: true,
  target: "es2022",
  external: [
    "@copilotkit/a2ui",
    "@copilotkit/a2ui/dom",
    "react",
    "react-dom",
    "react-dom/client",
    "zod",
  ],
};

function entry(name: "dom" | "react" | "react-catalog", dir: string) {
  return {
    ...shared,
    entry: { index: `src/${name}/index.ts` },
    outDir: `dist/${name}`,
    clean: false,
    // Through inputOptions, not plugins: it must run before the declaration
    // resolver, and also in the CommonJS declaration build.
    inputOptions(options: { plugins?: unknown }) {
      options.plugins = [importSiblingsFromPackage(dir), options.plugins];
    },
  };
}

export default defineConfig([
  { ...shared, entry: { index: "src/index.ts" }, outDir: "dist", clean: true },
  entry("dom", domDir),
  entry("react", reactDir),
  entry("react-catalog", reactCatalogDir),
]);

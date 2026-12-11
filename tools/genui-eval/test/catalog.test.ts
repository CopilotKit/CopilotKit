import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  appFunctions,
  catalogSource,
  childElements,
  loadCatalog,
  parseManifest,
  readManifestFile,
  uiFromManifest,
} from "../src/catalog";
import { buildCatalogManifest, standardUI } from "../src/engine";

const DEMO = fileURLToPath(
  new URL("../fixtures/catalogs/demo.json", import.meta.url),
);

describe("uiFromManifest", () => {
  it("gives back the manifest of the standard catalog unchanged", () => {
    const manifest = buildCatalogManifest(standardUI);
    expect(buildCatalogManifest(uiFromManifest(manifest))).toEqual(manifest);
  });

  it("gives back the manifest of a custom catalog unchanged", () => {
    const manifest = readManifestFile(DEMO);
    const ui = uiFromManifest(manifest);
    expect(ui.id).toBe("demo/cards@1");
    expect(buildCatalogManifest(ui)).toEqual(manifest);
  });
});

describe("catalogSource", () => {
  it("is the standard catalog without a ref or with 'standard'", () => {
    expect(catalogSource()).toEqual({ kind: "standard" });
    expect(loadCatalog(catalogSource("standard")).id).toBe(standardUI.id);
  });

  it("reads a manifest file, also in the { manifest } form of Compose", () => {
    const manifest = readManifestFile(DEMO);
    const dir = mkdtempSync(join(tmpdir(), "genui-eval-catalog-"));
    const file = join(dir, "compose.json");
    writeFileSync(file, JSON.stringify({ manifest }));
    const catalog = loadCatalog(catalogSource(file));
    expect(catalog.id).toBe("demo/cards@1");
    expect(Object.keys(catalog.ui.manifestComponents)).toEqual([
      "Column",
      "Row",
      "Heading",
      "KpiCard",
      "TextField",
      "Button",
    ]);
  });

  it("names the problem of a file that is not a manifest", () => {
    expect(() => parseManifest({ components: {} }, "x.json")).toThrow(
      "x.json: catalogId must be a non-empty string",
    );
    expect(() =>
      parseManifest({ catalogId: "a@1", components: { A: {} } }, "x.json"),
    ).toThrow('x.json: component "A" has no props JSON Schema');
  });
});

describe("childElements", () => {
  it("finds the children in nested objects and lists, not inside a child", () => {
    const el = (id: string) => ({ $$el: id, props: { inner: { $$el: "x" } } });
    const isElement = (value: unknown) =>
      typeof value === "object" && value !== null && "$$el" in value;
    const props = {
      title: "Tabs",
      child: el("a"),
      children: [el("b"), "text"],
      tabs: [
        { title: "One", child: el("c") },
        { title: "Two", child: el("d") },
      ],
      setValue: () => undefined,
    };
    expect(
      childElements(props, isElement).map((e) => (e as { $$el: string }).$$el),
    ).toEqual(["a", "b", "c", "d"]);
  });
});

describe("appFunctions", () => {
  it("exposes the app functions of a manifest, and none for the standard catalog", () => {
    const manifest = readManifestFile(DEMO);
    const catalog = loadCatalog({
      kind: "manifest",
      file: DEMO,
      manifest: {
        ...manifest,
        functions: {
          ...manifest.functions,
          lookup: { parameters: { type: "object" } },
        },
      },
    });
    expect(Object.keys(appFunctions(catalog))).toEqual(["lookup"]);
    expect(appFunctions(loadCatalog())).toEqual({});
  });
});

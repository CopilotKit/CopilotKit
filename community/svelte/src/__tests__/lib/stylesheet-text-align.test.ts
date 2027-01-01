import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "postcss";
import { describe, expect, it } from "vitest";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const globalsCss = resolve(pkgRoot, "src/styles/globals.css");
const builtCss = resolve(pkgRoot, "dist/styles.css");

function textAlignOnCopilotkitBase(css: string): string[] {
  const values: string[] = [];
  parse(css).walkAtRules("layer", (layer) => {
    if (layer.params !== "base") return;
    layer.walkRules((rule) => {
      const selectors = rule.selectors.map((selector) => selector.trim());
      if (!selectors.includes("[data-copilotkit]")) return;
      rule.walkDecls("text-align", (decl) => {
        values.push(decl.value);
      });
    });
  });
  return values;
}

describe("chat stylesheet isolation", () => {
  it("sets text-align: start on [data-copilotkit] so host page alignment does not leak in", () => {
    expect(textAlignOnCopilotkitBase(readFileSync(globalsCss, "utf8"))).toEqual([
      "start",
    ]);
  });

  it("keeps text-align: start on the built [data-copilotkit] base rule", () => {
    mkdirSync(resolve(pkgRoot, "dist"), { recursive: true });
    execFileSync("pnpm", ["build:css"], { cwd: pkgRoot, stdio: "pipe" });
    expect(textAlignOnCopilotkitBase(readFileSync(builtCss, "utf8"))).toEqual([
      "start",
    ]);
  });
});

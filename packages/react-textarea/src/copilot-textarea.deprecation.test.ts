import path from "node:path";
import ts from "typescript";
import { afterAll, assert, beforeAll, expect, it } from "vitest";

const entrypoints = [
  "./src/index",
  "./src/components",
  "./src/components/copilot-textarea/copilot-textarea",
];

const packageRoot = path.resolve(__dirname, "..");
const consumers = new Map(
  entrypoints.map((entrypoint, index) => [
    entrypoint,
    {
      file: path.join(packageRoot, `deprecation-consumer-${index}.tsx`),
      source: `
import { CopilotTextarea, type CopilotTextareaProps } from "${entrypoint}";
CopilotTextarea;
type Props = CopilotTextareaProps;
`,
    },
  ]),
);
const sources = new Map(
  [...consumers.values()].map(({ file, source }) => [file, source]),
);

let service: ts.LanguageService | undefined;

// One language service checks every entrypoint. Building its program loads
// the TypeScript lib and the package's dependency types, which takes several
// seconds on a busy CI runner, so it happens here, with its own timeout,
// instead of inside the first test.
beforeAll(() => {
  service = ts.createLanguageService({
    ...ts.sys,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCompilationSettings: () => ({
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ESNext,
      types: [],
    }),
    getScriptFileNames: () => [...sources.keys()],
    getScriptVersion: () => "0",
    getScriptSnapshot: (file) => {
      const text = sources.get(file) ?? ts.sys.readFile(file);
      return text === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => packageRoot,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
  });
  service.getProgram()?.getTypeChecker();
}, 60_000);

afterAll(() => {
  service?.dispose();
});

it.each(entrypoints)(
  "exposes editor deprecation guidance through %s",
  (entrypoint) => {
    assert(service, "language service was not created");
    const consumer = consumers.get(entrypoint);
    assert(consumer, `${entrypoint}: no consumer file`);
    const { file, source } = consumer;

    for (const name of ["CopilotTextarea", "CopilotTextareaProps"]) {
      const info = service.getQuickInfoAtPosition(
        file,
        source.lastIndexOf(`${name};`),
      );
      assert(info, `${entrypoint}: ${name} has no quick info`);
      expect(
        source.slice(
          info.textSpan.start,
          info.textSpan.start + info.textSpan.length,
        ),
      ).toBe(name);
      const tag = info.tags?.find(
        (candidate) => candidate.name === "deprecated",
      );
      expect(tag, `${entrypoint}: ${name}`).toBeDefined();
      const warning = ts.displayPartsToString(tag?.text);
      for (const text of [
        "Since 1.68.2. The v1 SDK is deprecated. Use v2 instead.",
        "No 1:1 v2 replacement is available.",
        "@copilotkit/react-core/v2",
        "https://docs.copilotkit.ai/",
        "https://docs.copilotkit.ai/reference/v2",
        "https://docs.copilotkit.ai/migrate/v2",
      ]) {
        expect(warning).toContain(text);
      }
    }
  },
);

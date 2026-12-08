import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Message } from "@ag-ui/client";
import {
  a2ui,
  createGenerativeUI,
  jsonRender,
  openuiLang,
} from "@copilotkit/shared/generative-ui";
import type { GenerativeUIFormat } from "@copilotkit/shared/generative-ui";
import { buildMarkdownSurfaces, MarkdownBuildCache } from "../markdown-source";

const Noop = () => null;
const ui = createGenerativeUI({
  id: "app",
  components: {
    Column: { component: Noop, slots: { children: "multiple" } },
    Button: {
      component: Noop,
      props: z.object({ label: z.string() }),
      events: { onClick: { parameters: z.object({}) } },
    },
  },
});

/** The json-render patches of a Column root with one Buy button. */
const buyPatches = [
  { op: "add", path: "/root", value: "main" },
  {
    op: "add",
    path: "/elements/main",
    value: { type: "Column", children: ["buy"] },
  },
  {
    op: "add",
    path: "/elements/buy",
    value: { type: "Button", props: { label: "Buy" } },
  },
];

/** The A2UI 1.0 operations that `buyPatches` give on the surface `m1-0`. */
const buyOperations = [
  { version: "1.0", createSurface: { surfaceId: "m1-0", catalogId: "app" } },
  {
    version: "1.0",
    updateComponents: {
      surfaceId: "m1-0",
      components: [{ id: "root", component: "Column", children: ["buy"] }],
    },
  },
  {
    version: "1.0",
    updateComponents: {
      surfaceId: "m1-0",
      components: [{ id: "buy", component: "Button", label: "Buy" }],
    },
  },
];

/** The last patch of `buyPatches`, cut off in the middle. */
const unfinishedBuyLine =
  '{"op":"add","path":"/elements/buy","value":{"type":"Bu';

/** One JSON patch on each line, each line ended. */
function lines(patches: object[]) {
  return patches.map((patch) => `${JSON.stringify(patch)}\n`).join("");
}

/** A fence of `language` around `body`. Leave `close` false to keep it open. */
function fence(language: string, body: string, close = true) {
  return `\`\`\`${language}\n${body}${close ? "```\n" : ""}`;
}

function assistant(content: string): Message {
  return { id: "m1", role: "assistant", content };
}

function build(
  content: string,
  options: { format?: GenerativeUIFormat; running?: boolean } = {},
) {
  return buildMarkdownSurfaces([assistant(content)], {
    ui,
    functions: {},
    running: options.running ?? false,
    format: options.format,
  });
}

describe("buildMarkdownSurfaces with a json-render format", () => {
  it("builds a surface from a closed json-render fence between prose", () => {
    const content = `Here you go:\n\n${fence("json-render", lines(buyPatches))}\nAnything else?`;
    const result = build(content, { format: jsonRender() });

    expect(result.surfaces).toEqual([
      {
        surfaceId: "m1-0",
        target: "chat",
        catalogId: "app",
        operations: buyOperations,
        status: "ready",
        rejected: [],
      },
    ]);
    expect(result.fences.get("m1:0")).toEqual([
      { kind: "surface", surfaceId: "m1-0" },
    ]);
  });

  it("holds back the unfinished last line of a streaming fence", () => {
    const body = `${lines(buyPatches.slice(0, 2))}${unfinishedBuyLine}`;
    const result = build(`Intro\n${fence("json-render", body, false)}`, {
      format: jsonRender(),
      running: true,
    });

    expect(result.surfaces).toHaveLength(1);
    expect(result.surfaces[0]?.operations).toEqual(buyOperations.slice(0, 2));
    expect(result.surfaces[0]?.status).toBe("streaming");
    expect(result.surfaces[0]?.rejected).toEqual([]);
  });

  it("rejects the broken last line of a closed fence with a reason", () => {
    const body = `${lines(buyPatches.slice(0, 2))}${unfinishedBuyLine}\n`;
    const result = build(fence("json-render", body), { format: jsonRender() });

    expect(result.surfaces[0]?.operations).toEqual(buyOperations.slice(0, 2));
    expect(result.surfaces[0]?.status).toBe("ready");
    expect(result.surfaces[0]?.rejected).toEqual([
      { index: 2, reason: "patch is not valid JSON" },
    ]);
  });

  it("validates the translated operations against the catalog", () => {
    const patches = [
      { op: "add", path: "/root", value: "main" },
      { op: "add", path: "/elements/main", value: { type: "Chart" } },
    ];
    const result = build(fence("json-render", lines(patches)), {
      format: jsonRender(),
    });

    expect(result.surfaces[0]?.operations).toEqual(buyOperations.slice(0, 1));
    expect(result.surfaces[0]?.rejected).toEqual([
      { index: 1, reason: expect.stringContaining("Chart") },
    ]);
  });

  it("ignores a2ui fences", () => {
    const a2uiBody = `${JSON.stringify(buyOperations[0])}\n`;
    const result = build(fence("a2ui", a2uiBody), { format: jsonRender() });

    expect(result.surfaces).toEqual([]);
    expect(result.fences.size).toBe(0);
  });

  it("builds again from the fences of the new format when the format changes", () => {
    const a2uiOperations = [
      { version: "1.0", createSurface: { surfaceId: "s1", catalogId: "app" } },
    ];
    const content = `${fence("a2ui", lines(a2uiOperations))}${fence("json-render", lines(buyPatches))}`;
    const cache = new MarkdownBuildCache();
    const buildWith = (format: GenerativeUIFormat) =>
      buildMarkdownSurfaces([assistant(content)], {
        ui,
        functions: {},
        running: false,
        cache,
        format,
      });

    expect(buildWith(a2ui()).surfaces.map((s) => s.surfaceId)).toEqual(["s1"]);
    expect(buildWith(jsonRender()).surfaces.map((s) => s.surfaceId)).toEqual([
      "m1-0",
    ]);
  });
});

/** The OpenUI Lang statements that give `buyOperations`, one on each line. */
const buyStatements = 'root = Column([buy])\nbuy = Button("Buy")\n';

describe("buildMarkdownSurfaces with the OpenUI Lang format", () => {
  it("builds a surface from a closed openui fence between prose", () => {
    const content = `Here you go:\n\n${fence("openui", buyStatements)}\nAnything else?`;
    const result = build(content, { format: openuiLang() });

    expect(result.surfaces).toEqual([
      {
        surfaceId: "m1-0",
        target: "chat",
        catalogId: "app",
        operations: buyOperations,
        status: "ready",
        rejected: [],
      },
    ]);
  });

  it("reads only the complete lines of a streaming fence", () => {
    const body = 'root = Column([buy])\nbuy = Button("Bu';
    const result = build(`Intro\n${fence("openui", body, false)}`, {
      format: openuiLang(),
      running: true,
    });

    expect(result.surfaces).toHaveLength(1);
    expect(result.surfaces[0]?.operations).toEqual(buyOperations.slice(0, 2));
    expect(result.surfaces[0]?.status).toBe("streaming");
    expect(result.surfaces[0]?.rejected).toEqual([]);
  });

  it("puts a statement it cannot translate in the rejected list", () => {
    const body = `${buyStatements}x = Query("t", {}, {})\n`;
    const result = build(fence("openui", body), { format: openuiLang() });

    expect(result.surfaces[0]?.operations).toEqual(buyOperations);
    expect(result.surfaces[0]?.rejected).toEqual([
      {
        index: 3,
        reason:
          'statement "x": Query and Mutation are not supported; write the data as a literal statement, like items = [...]',
      },
    ]);
  });

  it.each([
    ["json-render", lines(buyPatches)],
    ["a2ui", lines(buyOperations)],
  ])("ignores %s fences", (language, body) => {
    const result = build(fence(language, body), { format: openuiLang() });

    expect(result.surfaces).toEqual([]);
    expect(result.fences.size).toBe(0);
  });
});

describe("buildMarkdownSurfaces with a custom format", () => {
  /** A format whose translator always ends inside an unfinished item. */
  function truncatingFormat(fenceLanguage: string | undefined) {
    const format: GenerativeUIFormat = {
      id: "truncating",
      fence: fenceLanguage,
      prompt: () => "",
      createTranslator: () => ({
        push: () => ({ outputs: [] }),
        end: () => ({ outputs: [], truncated: true }),
      }),
    };
    return format;
  }

  it("rejects a fence that ends inside an unfinished item", () => {
    const result = build(fence("custom", "{\n"), {
      format: truncatingFormat("custom"),
    });

    expect(result.surfaces).toEqual([
      {
        surfaceId: "m1-0",
        target: "chat",
        catalogId: "app",
        operations: [],
        status: "ready",
        rejected: [
          { index: 0, reason: "the fence ended inside an unfinished item" },
        ],
      },
    ]);
  });

  it("makes no surfaces when the format has no fence", () => {
    const result = build(fence("a2ui", "{}\n"), {
      format: truncatingFormat(undefined),
    });

    expect(result.surfaces).toEqual([]);
  });
});

describe("buildMarkdownSurfaces with no format", () => {
  it("reads a2ui fences and leaves json-render fences as prose", () => {
    const a2uiOperations = [
      { version: "1.0", createSurface: { surfaceId: "s1", catalogId: "app" } },
    ];
    const content = `${fence("json-render", lines(buyPatches))}${fence("a2ui", lines(a2uiOperations))}`;
    const result = build(content);

    expect(result.surfaces.map((s) => s.surfaceId)).toEqual(["s1"]);
  });
});

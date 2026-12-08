import type { LanguageModelV3 } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { loadCases } from "../src/cases";
import { createFakeModel } from "../src/fake";
import { EventType } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/client";
import { from } from "rxjs";
import {
  applyPatch,
  collect,
  fenceParseErrors,
  runSample,
} from "../src/harness";

const cases = Object.fromEntries(loadCases("train").map((c) => [c.id, c]));
const entry = { model: "fake:offline" };
const model = () => createFakeModel("fake:offline");

describe("runSample", () => {
  it("turns a markdown reply with a map fence into one surface with a Map", async () => {
    const out = await runSample({
      case: cases["cafes-map"],
      transport: "markdown",
      entry,
      model: model(),
    });
    expect(out.error).toBeUndefined();
    expect(out.parseErrors).toEqual([]);
    expect(out.surfaces).toHaveLength(1);
    const ops = JSON.stringify(out.surfaces[0].operations);
    expect(ops).toContain('"component":"Map"');
    expect(out.systemPrompt).toContain("Generative UI markdown guide");
    expect(out.systemPrompt).toContain("Generative UI component schema");
    expect(out.promptTokens).toBeGreaterThan(1000);
  });

  it("runs a tool reply through the middleware into a surface", async () => {
    const out = await runSample({
      case: cases["cafes-map"],
      transport: "tool",
      entry,
      model: model(),
    });
    expect(out.error).toBeUndefined();
    expect(out.toolCalls).toHaveLength(1);
    expect(out.surfaces).toHaveLength(1);
    expect(out.rejected).toEqual([]);
    expect(out.surfaces[0].operations).toHaveLength(2);
    expect(out.systemPrompt).toContain("Generative UI guide");
  });

  it("sends the case's app context to the agent, on both transports", async () => {
    const withContext = {
      ...cases["cafes-map"],
      context: [
        {
          description: "Places near the user",
          value: { name: "CAFE-UNDER-TEST" },
        },
      ],
    };
    for (const transport of ["markdown", "tool"] as const) {
      const out = await runSample({
        case: withContext,
        transport,
        entry,
        model: model(),
      });
      expect(out.systemPrompt).toContain("Places near the user");
      expect(out.systemPrompt).toContain('{"name":"CAFE-UNDER-TEST"}');
    }
  });

  it("gives no surface for a prose reply", async () => {
    const out = await runSample({
      case: cases["capital-of-france"],
      transport: "markdown",
      entry,
      model: model(),
    });
    expect(out.surfaces).toEqual([]);
    expect(out.text.length).toBeGreaterThan(0);
  });

  it("counts a fence line the client repairs apart from one it cannot use", () => {
    const ok =
      '{"version":"1.0","updateComponents":{"surfaceId":"s","components":[{"id":"t","component":"Text","text":"Hi"}]}}';
    const oneShort = ok.slice(0, -1);
    const twoShort = ok.slice(0, -2);
    const { errors, repaired } = fenceParseErrors(
      `\`\`\`a2ui\n${ok}\n${oneShort}\n${twoShort}\n\`\`\``,
    );
    expect(repaired).toEqual([oneShort]);
    expect(errors).toEqual([`invalid fence line: ${twoShort}`]);
  });

  it("reports a fence line that is not valid JSON", async () => {
    const out = await runSample({
      case: cases["engine-strokes"],
      transport: "markdown",
      entry,
      model: model(),
    });
    expect(out.parseErrors.length).toBeGreaterThan(0);
    expect(out.parseErrors[0]).toContain("invalid fence line");
  });

  it("puts the spec's guide in the prompt, on both transports", async () => {
    const { defaultGenerativeUIPromptSpec } =
      await import("@copilotkit/shared");
    const spec = defaultGenerativeUIPromptSpec();
    spec.markdown.intro = "MARKDOWN-INTRO-UNDER-TEST";
    spec.tool.intro = "TOOL-INTRO-UNDER-TEST";
    spec.descriptions = { Map: "MAP-DESCRIPTION-UNDER-TEST" };
    const md = await runSample({
      case: cases["cafes-map"],
      transport: "markdown",
      entry,
      model: model(),
      spec,
    });
    expect(md.systemPrompt).toContain("MARKDOWN-INTRO-UNDER-TEST");
    expect(md.systemPrompt).toContain("MAP-DESCRIPTION-UNDER-TEST");
    const tool = await runSample({
      case: cases["cafes-map"],
      transport: "tool",
      entry,
      model: model(),
      spec,
    });
    expect(tool.systemPrompt).toContain("TOOL-INTRO-UNDER-TEST");
    expect(tool.systemPrompt).toContain("MAP-DESCRIPTION-UNDER-TEST");
  });
});

describe("runSample with a broken tool call", () => {
  it("records malformed render_ui arguments instead of failing the run", async () => {
    const out = await runSample({
      case: cases["budget-chart"],
      transport: "tool",
      entry,
      model: createFakeModel(
        "fake:unit",
        new URL("./fixtures/", import.meta.url).pathname,
      ),
    });
    expect(out.surfaces).toEqual([]);
    expect(out.parseErrors.length + (out.error ? 1 : 0)).toBeGreaterThan(0);
  });
});

describe("runSample with a rejected operation", () => {
  it("keeps the rejections the runtime only reports in its tool result", async () => {
    const out = await runSample({
      case: cases["laptop-compare"],
      transport: "tool",
      entry,
      model: createFakeModel(
        "fake:unit",
        new URL("./fixtures/", import.meta.url).pathname,
      ),
    });
    expect(out.surfaces).toHaveLength(1);
    expect(out.rejected.map((r) => r.reason).join(" ")).toContain("ghost");
  });
});

describe("runSample with a named target", () => {
  it("rejects a surface for a target the page does not have", async () => {
    const out = await runSample({
      case: cases["color-palette"],
      transport: "markdown",
      entry,
      model: createFakeModel(
        "fake:unit",
        new URL("./fixtures/", import.meta.url).pathname,
      ),
    });
    expect(out.surfaces).toEqual([]);
    expect(out.rejected[0]?.reason).toContain(
      'targets "sidebar", which is not mounted',
    );
  });
});

describe("runSample, what the user sees", () => {
  const unit = () =>
    createFakeModel(
      "fake:unit",
      new URL("./fixtures/", import.meta.url).pathname,
    );

  it("keeps the prose the client lifts out of a fence", async () => {
    const out = await runSample({
      case: cases["capital-of-france"],
      transport: "markdown",
      entry,
      model: unit(),
    });
    expect(out.visibleText).toContain("Paris is the capital of France.");
  });

  it("rejects a renderer function call from the model", async () => {
    const out = await runSample({
      case: cases["explain-closures"],
      transport: "markdown",
      entry,
      model: unit(),
    });
    expect(out.rejected.map((r) => r.reason).join(" ")).toContain(
      "callRendererFunction",
    );
  });
});

describe("collect", () => {
  it("reads the calls and results of render_ui only, not of an endpoint's own tools", async () => {
    const events = [
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "t1",
        toolCallName: "lookup",
      },
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "t1", delta: '{"id":7}' },
      {
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: "t1",
        messageId: "m1",
        content: JSON.stringify({ status: "error", reason: "not found" }),
      },
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "t2",
        toolCallName: "render_ui",
      },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "t2",
        delta: '{"operations":[]}',
      },
      {
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: "t2",
        messageId: "m2",
        content: JSON.stringify({ status: "error", reason: "bad operation" }),
      },
    ] as BaseEvent[];
    const collected = await collect(from(events));
    expect(collected.toolResults).toEqual([
      { rejected: [], reason: "bad operation" },
    ]);
    // Another tool's arguments are not a render_ui call.
    expect(collected.toolArgs).toEqual(['{"operations":[]}']);
  });
});

describe("applyPatch", () => {
  it("adds to a list, replaces a field, and removes a key", () => {
    const target = { operations: [1], status: "streaming", extra: true };
    applyPatch(target, [
      { op: "add", path: "/operations/-", value: 2 },
      { op: "replace", path: "/status", value: "complete" },
      { op: "remove", path: "/extra" },
    ]);
    expect(target).toEqual({ operations: [1, 2], status: "complete" });
  });
});

describe("the markdown transport", () => {
  it("preserves the production agent's state tools without injecting render_ui", async () => {
    const { MockLanguageModelV3 } = await import("ai/test");
    const seen: Array<{ tools?: unknown; roles: string[] }> = [];
    const spy = new MockLanguageModelV3({
      doStream: async (options) => {
        seen.push({
          tools: options.tools,
          roles: options.prompt.map((m) => m.role),
        });
        return (createFakeModel("fake:offline") as LanguageModelV3).doStream(
          options,
        );
      },
    });
    await runSample({
      case: cases["capital-of-france"],
      transport: "markdown",
      entry: { model: "x/y" },
      model: spy,
    });
    expect(seen[0].tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "AGUISendStateSnapshot" }),
        expect.objectContaining({ name: "AGUISendStateDelta" }),
      ]),
    );
    expect(seen[0].tools).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "render_ui" })]),
    );
    expect(seen[0].roles).toEqual(["system", "user"]);
  });
});

describe("a reply cut at the token cap", () => {
  it("is marked cut, from the finish reason", async () => {
    const { MockLanguageModelV3 } = await import("ai/test");
    const cutAt = new MockLanguageModelV3({
      doStream: async (options) => {
        const { stream } = await (
          createFakeModel("fake:offline") as LanguageModelV3
        ).doStream(options);
        const toLength = new TransformStream({
          transform(chunk, controller) {
            controller.enqueue(
              chunk.type === "finish"
                ? {
                    ...chunk,
                    finishReason: { unified: "length", raw: "length" },
                  }
                : chunk,
            );
          },
        });
        return { stream: stream.pipeThrough(toLength) };
      },
    });
    const cut = await runSample({
      case: cases["cafes-map"],
      transport: "markdown",
      entry: { model: "x/y" },
      model: cutAt,
    });
    expect(cut.cut).toBe(true);
    const whole = await runSample({
      case: cases["cafes-map"],
      transport: "markdown",
      entry,
      model: model(),
    });
    expect(whole.cut).toBeUndefined();
  });
});

import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  LanguageModelV3,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import { EventType, transformChunks } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import {
  GENERATIVE_UI_ACTIVITY_TYPE,
  defaultGenerativeUIPromptSpec,
} from "@copilotkit/shared";
import { BuiltInAgent } from "@copilotkit/runtime/v2";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { concat, from, map, of, timer } from "rxjs";
import type { Observable } from "rxjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadCases } from "../src/cases";
import type { EvalCase } from "../src/cases";
import type { Transport } from "../src/config";
import { createFakeModel } from "../src/fake";
import {
  applyPatch,
  collect,
  fenceParseErrors,
  runSample,
} from "../src/harness";

const cases = Object.fromEntries(loadCases("train").map((c) => [c.id, c]));
const entry = { model: "fake:offline" };
const model = () => createFakeModel("fake:offline");
/** The fake model that replies from test/fixtures/unit. */
const unitModel = () =>
  createFakeModel(
    "fake:unit",
    new URL("./fixtures/", import.meta.url).pathname,
  );

/** One case through runSample, on the offline fake model unless given another. */
function runCase(
  c: EvalCase,
  transport: Transport,
  options: Partial<Parameters<typeof runSample>[0]> = {},
) {
  return runSample({ case: c, transport, entry, model: model(), ...options });
}

/** A model that streams a fixed text reply in 80-character deltas, as the fake does. */
function replyModel(text: string) {
  const deltas = text.match(/[\s\S]{1,80}/g) ?? [""];
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream<LanguageModelV3StreamPart>({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          ...deltas.map((delta) => ({
            type: "text-delta" as const,
            id: "t1",
            delta,
          })),
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 100,
                noCache: 100,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 50, text: 50, reasoning: undefined },
            },
          },
        ],
      }),
    }),
  });
}

/** A Map surface with a root: one A2UI operation, 152 characters as JSON. */
const NOTE_OPERATION = {
  version: "1.0",
  createSurface: {
    surfaceId: "note",
    components: [
      {
        id: "root",
        component: "Map",
        markers: [{ label: "Home", lat: 48.2, lng: 16.4 }],
      },
    ],
  },
};
const NOTE_FENCE = `\`\`\`a2ui\n${JSON.stringify(NOTE_OPERATION)}\n\`\`\``;
/** A reply with prose around one fence. */
const NOTE_REPLY = `Here is a short note for you, as asked.\n\n${NOTE_FENCE}\n\nThat is all there is to it, nothing more.`;

/** A note case: its intent and data are 39 characters as JSON. */
const noteCase: EvalCase = {
  ...cases["cafes-map"],
  message: "Show a note",
  context: [{ description: "Note", value: { n: 1 } }],
};

/** A text-message stream with these deltas, for `collect`. */
function textEvents(deltas: string[]) {
  return deltas.map((delta) => ({
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: "m1",
    delta,
  })) as BaseEvent[];
}

/**
 * A server for the endpoints the harness calls over HTTP:
 * - `/mcp`: a Compose MCP server, just enough for `callCompose`. It lists a
 *   `compose` tool of 78 characters as JSON and answers every call with
 *   `NOTE_OPERATION`.
 * - `/run`: a CopilotKit runtime's agent run route, a built-in agent that
 *   streams `NOTE_REPLY` back as SSE.
 */
let server: Server;
let origin: string;
const COMPOSE_TOOL = {
  name: "compose",
  description: "Renders UI.",
  inputSchema: { type: "object" },
};

beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === "/run") {
      const agent = new BuiltInAgent({
        model: replyModel(NOTE_REPLY),
        maxSteps: 1,
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      // A runtime sends text as start, content and end events, not chunks.
      agent
        .run(body as RunAgentInput)
        .pipe(transformChunks())
        .subscribe({
          next: (event) => res.write(`data: ${JSON.stringify(event)}\n\n`),
          error: () => res.end(),
          complete: () => res.end(),
        });
      return;
    }
    if (body.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: body.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "compose-test", version: "0" },
      },
      "tools/list": { tools: [COMPOSE_TOOL] },
      "tools/call": {
        content: [{ type: "text", text: "{}" }],
        structuredContent: { operations: [NOTE_OPERATION] },
      },
    };
    res
      .writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "s1",
      })
      .end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: results[body.method],
        }),
      );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("runSample", () => {
  it("turns a markdown reply with a map fence into one surface with a Map", async () => {
    const out = await runCase(cases["cafes-map"], "markdown");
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
    const out = await runCase(cases["cafes-map"], "tool");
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
      const out = await runCase(withContext, transport);
      expect(out.systemPrompt).toContain("Places near the user");
      expect(out.systemPrompt).toContain('{"name":"CAFE-UNDER-TEST"}');
    }
  });

  it("gives no surface for a prose reply", async () => {
    const out = await runCase(cases["capital-of-france"], "markdown");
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
    const out = await runCase(cases["engine-strokes"], "markdown");
    expect(out.parseErrors.length).toBeGreaterThan(0);
    expect(out.parseErrors[0]).toContain("invalid fence line");
  });

  it("puts the spec's guide in the prompt, on both transports", async () => {
    const spec = defaultGenerativeUIPromptSpec();
    spec.markdown.intro = "MARKDOWN-INTRO-UNDER-TEST";
    spec.tool.intro = "TOOL-INTRO-UNDER-TEST";
    spec.descriptions = { Map: "MAP-DESCRIPTION-UNDER-TEST" };
    const md = await runCase(cases["cafes-map"], "markdown", { spec });
    expect(md.systemPrompt).toContain("MARKDOWN-INTRO-UNDER-TEST");
    expect(md.systemPrompt).toContain("MAP-DESCRIPTION-UNDER-TEST");
    const tool = await runCase(cases["cafes-map"], "tool", { spec });
    expect(tool.systemPrompt).toContain("TOOL-INTRO-UNDER-TEST");
    expect(tool.systemPrompt).toContain("MAP-DESCRIPTION-UNDER-TEST");
  });
});

describe("runSample with a broken tool call", () => {
  it("records malformed render_ui arguments instead of failing the run", async () => {
    const out = await runCase(cases["budget-chart"], "tool", {
      model: unitModel(),
    });
    expect(out.surfaces).toEqual([]);
    expect(out.parseErrors.length + (out.error ? 1 : 0)).toBeGreaterThan(0);
  });
});

describe("runSample with a rejected operation", () => {
  it("keeps the rejections the runtime only reports in its tool result", async () => {
    const out = await runCase(cases["laptop-compare"], "tool", {
      model: unitModel(),
    });
    expect(out.surfaces).toHaveLength(1);
    expect(out.rejected.map((r) => r.reason).join(" ")).toContain("ghost");
  });
});

describe("runSample with a named target", () => {
  it("rejects a surface for a target the page does not have", async () => {
    const out = await runCase(cases["color-palette"], "markdown", {
      model: unitModel(),
    });
    expect(out.surfaces).toEqual([]);
    expect(out.rejected[0]?.reason).toContain(
      'targets "sidebar", which is not mounted',
    );
  });
});

describe("runSample, what the user sees", () => {
  it("keeps the prose the client lifts out of a fence", async () => {
    const out = await runCase(cases["capital-of-france"], "markdown", {
      model: unitModel(),
    });
    expect(out.visibleText).toContain("Paris is the capital of France.");
  });

  it("rejects a renderer function call from the model", async () => {
    const out = await runCase(cases["explain-closures"], "markdown", {
      model: unitModel(),
    });
    expect(out.rejected.map((r) => r.reason).join(" ")).toContain(
      "callRendererFunction",
    );
  });
});

describe("runSample timing", () => {
  it("times the first and final render of a markdown fence within the run", async () => {
    const { timing } = await runCase(cases["cafes-map"], "markdown");
    expect(timing?.firstRenderMs).not.toBeNull();
    expect(timing?.finalRenderMs).not.toBeNull();
    expect(timing?.firstRenderMs).toBeLessThanOrEqual(
      timing?.finalRenderMs ?? -1,
    );
    expect(timing?.finalRenderMs).toBeLessThanOrEqual(timing?.totalMs ?? -1);
  });

  it("times the render of a tool reply from its activity events", async () => {
    const { timing } = await runCase(cases["cafes-map"], "tool");
    expect(timing?.firstRenderMs).not.toBeNull();
    expect(timing?.firstRenderMs).toBeLessThanOrEqual(
      timing?.finalRenderMs ?? -1,
    );
    expect(timing?.finalRenderMs).toBeLessThanOrEqual(timing?.totalMs ?? -1);
  });

  it("has no render times for a prose reply, only the run time", async () => {
    const { timing } = await runCase(cases["capital-of-france"], "markdown");
    expect(timing?.firstRenderMs).toBeNull();
    expect(timing?.finalRenderMs).toBeNull();
    expect(timing?.totalMs).toBeGreaterThanOrEqual(0);
  });
});

describe("runSample agent cost", () => {
  it("counts the render_ui tool and the guide on the tool transport", async () => {
    const { agentCost } = await runCase(cases["cafes-map"], "tool");
    expect(agentCost?.tools).toBe(1);
    expect(agentCost?.toolTokens).toBeGreaterThan(0);
    expect(agentCost?.contextTokens).toBeGreaterThan(0);
    expect(agentCost?.outputTokens).toBeGreaterThan(0);
  });

  it("counts no tools on markdown, the guide as context and only the fence as output", async () => {
    const { agentCost } = await runCase(noteCase, "markdown", {
      entry: { model: "x/y" },
      model: replyModel(NOTE_REPLY),
    });
    expect(agentCost?.tools).toBe(0);
    expect(agentCost?.toolTokens).toBe(0);
    expect(agentCost?.contextTokens).toBeGreaterThan(0);
    // The fence's one line (152 characters) and its new line: 153 / 4, rounded up.
    expect(agentCost?.outputTokens).toBe(39);
  });

  it("does not count the case's own context as generative UI context", async () => {
    const bigData = {
      ...noteCase,
      context: [{ description: "Rows", value: "x".repeat(4000) }],
    };
    for (const transport of ["markdown", "tool"] as const) {
      const small = await runCase(noteCase, transport);
      const big = await runCase(bigData, transport);
      expect(small.agentCost?.contextTokens).toBeGreaterThan(0);
      expect(big.agentCost?.contextTokens).toBe(small.agentCost?.contextTokens);
    }
  });

  it("leaves tools and context unknown for a runtime endpoint", async () => {
    const { agentCost, timing } = await runSample({
      case: noteCase,
      transport: "markdown",
      entry: { model: `runtime:${origin}/run` },
    });
    expect(agentCost).toEqual({
      tools: null,
      toolTokens: null,
      contextTokens: null,
      outputTokens: 39,
    });
    expect(timing?.firstRenderMs).not.toBeNull();
  });

  it("counts one tool, no context and the intent and data for Compose", async () => {
    const { agentCost, timing } = await runSample({
      case: noteCase,
      transport: "markdown",
      entry: { model: `compose:${origin}/mcp` },
    });
    expect(agentCost).toEqual({
      tools: 1,
      // The listed compose tool, 78 characters: 78 / 4, rounded up.
      toolTokens: 20,
      contextTokens: 0,
      // {"intent":"Show a note","data":{"n":1}}: 39 / 4, rounded up.
      outputTokens: 10,
    });
    expect(timing?.firstRenderMs).not.toBeNull();
    expect(timing?.finalRenderMs).toBe(timing?.firstRenderMs);
    expect(timing?.totalMs).toBe(timing?.firstRenderMs);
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

  it("counts a surface as rendered only once it has a root", async () => {
    const snapshot = {
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId: "s1",
      activityType: GENERATIVE_UI_ACTIVITY_TYPE,
      content: {
        surfaceId: "s",
        target: "chat",
        catalogId: "c",
        status: "streaming",
        rejected: [],
        operations: [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "s",
              components: [{ id: "t", component: "Text", text: "Hi" }],
            },
          },
        ],
      },
    };
    const addRoot = {
      type: EventType.ACTIVITY_DELTA,
      messageId: "s1",
      activityType: GENERATIVE_UI_ACTIVITY_TYPE,
      patch: [
        {
          op: "add",
          path: "/operations/-",
          value: {
            version: "1.0",
            updateComponents: {
              surfaceId: "s",
              components: [
                { id: "root", component: "Column", children: ["t"] },
              ],
            },
          },
        },
      ],
    };
    const withoutRoot = await collect(from([snapshot] as BaseEvent[]));
    expect(withoutRoot.timing.firstRenderMs).toBeNull();
    const withRoot = await collect(
      from([structuredClone(snapshot), addRoot] as BaseEvent[]),
    );
    expect(withRoot.timing.firstRenderMs).not.toBeNull();
  });

  it("does not move the final render for a later surface that has no root", async () => {
    const surface = (id: string, components: object[]) => ({
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId: id,
      activityType: GENERATIVE_UI_ACTIVITY_TYPE,
      content: {
        surfaceId: id,
        target: "chat",
        catalogId: "c",
        status: "streaming",
        rejected: [],
        operations: [
          { version: "1.0", createSurface: { surfaceId: id, components } },
        ],
      },
    });
    const rooted = surface("a", [
      { id: "root", component: "Text", text: "Hi" },
    ]);
    const rootless = surface("b", []);
    const collected = await collect(
      concat(
        of(rooted),
        timer(30).pipe(map(() => rootless)),
      ) as Observable<BaseEvent>,
    );
    expect(collected.timing.firstRenderMs).not.toBeNull();
    expect(collected.timing.finalRenderMs).toBe(collected.timing.firstRenderMs);
  });

  it("checks the reply text once more at the end when its last delta has no new line", async () => {
    const collected = await collect(from(textEvents(["intro\n", "root"])), {
      renderKey: (text) => (text.includes("root") ? text : null),
    });
    expect(collected.timing.firstRenderMs).not.toBeNull();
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
    await runCase(cases["capital-of-france"], "markdown", {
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
    const cut = await runCase(cases["cafes-map"], "markdown", {
      entry: { model: "x/y" },
      model: cutAt,
    });
    expect(cut.cut).toBe(true);
    const whole = await runCase(cases["cafes-map"], "markdown");
    expect(whole.cut).toBeUndefined();
  });
});

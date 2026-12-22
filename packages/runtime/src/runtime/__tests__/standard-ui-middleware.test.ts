import { EventType } from "@ag-ui/client";
import type {
  ActivitySnapshotEvent,
  BaseEvent,
  Message,
  MessagesSnapshotEvent,
  RunAgentInput,
} from "@ag-ui/client";
import { firstValueFrom, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { createHashbrownAdapter } from "@standard_ui/hashbrown";
import { jsonRender } from "@standard_ui/json-render";
import { createOpenUI } from "@standard_ui/openui";
import type { StandardUIV1 } from "@standard_ui/ag-ui";
import {
  GENERATIVE_UI_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
} from "@copilotkit/shared";
import {
  CopilotKitStandardUIMiddleware,
  StandardUIThreads,
  a2uiFromCatalog,
} from "../generative-ui";
import type { GenerativeUIAdapterFactory } from "../generative-ui";
import {
  ScriptedAgent,
  chunk,
  renderCall,
  uiProps,
} from "./helpers/standard-ui-agent";

type Format = StandardUIV1 | GenerativeUIAdapterFactory;

const markdownProps = () =>
  uiProps({ extensions: { copilotkit_transport: "markdown" } });
/**
 * The forwardedProps of a run whose client sets `includeCatalog: false`:
 * the inline catalog has no `components`.
 */
function noCatalogProps(transport: "tool" | "markdown" = "tool") {
  const props = uiProps({ extensions: { copilotkit_transport: transport } });
  const [catalog] = props.copilotkit.ui["1.0"].inlineCatalogs ?? [];
  delete catalog?.components;
  return props;
}

const sidebarProps = () =>
  uiProps({
    extensions: {
      copilotkit_targets: [
        { id: "chat", kind: "chat" },
        { id: "sidebar", kind: "inline", description: "The right panel" },
      ],
    },
  });

/** One adapter, with a document in its language that shows one ProductCard. */
interface Library {
  name: string;
  format: Format;
  /** The info string of the fence opener that the guide names. */
  fence: string;
  /** The `render_ui` args, without a target. */
  args: string;
  /** The text inside the fence. */
  fenced: string;
}

const a2uiMessages = [
  {
    version: "1.0",
    createSurface: {
      surfaceId: "s1",
      catalogId: "shop",
      components: [{ id: "root", component: "ProductCard", name: "Lamp" }],
    },
  },
];

const hashbrownDocument = {
  ui: [{ ProductCard: { props: { name: "Lamp" } } }],
};

const jsonRenderSpec = {
  root: "card",
  elements: {
    card: { type: "ProductCard", props: { name: "Lamp" }, children: [] },
  },
};

const openuiProgram = 'root = ProductCard("Lamp")';

const libraries: Library[] = [
  {
    name: "A2UI JSON",
    format: a2uiFromCatalog({ inferenceFormat: "json" }),
    fence: "a2ui",
    args: JSON.stringify({ messages: a2uiMessages }),
    fenced: JSON.stringify({ messages: a2uiMessages }),
  },
  {
    name: "A2UI Express (default)",
    format: a2uiFromCatalog(),
    fence: 'ui language="text/vnd.a2ui-express"',
    args: JSON.stringify({ ui: 'root = ProductCard("Lamp")' }),
    fenced: 'root = ProductCard("Lamp")',
  },
  {
    name: "OpenUI",
    format: createOpenUI({
      library: {
        root: "ProductCard",
        schema: {
          properties: { ProductCard: { $ref: "#/$defs/ProductCard" } },
          $defs: {
            ProductCard: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
            },
          },
        },
      },
    }),
    fence: 'ui language="text/vnd.openui-lang;version=1.0"',
    args: JSON.stringify({ ui: openuiProgram }),
    fenced: openuiProgram,
  },
  {
    name: "Hashbrown",
    format: createHashbrownAdapter({
      components: [
        {
          name: "ProductCard",
          description: "A product",
          props: { name: { type: "string" } },
        },
      ],
    }),
    fence: 'ui language="application/vnd.hashbrown.ui+json;version=0.9"',
    args: JSON.stringify(hashbrownDocument),
    fenced: JSON.stringify(hashbrownDocument),
  },
  {
    name: "json-render",
    format: jsonRender,
    fence: 'ui language="application/vnd.json-render+json;version=0.23"',
    args: JSON.stringify(jsonRenderSpec),
    fenced: JSON.stringify(jsonRenderSpec),
  },
];

function fencedText(fence: string, body: string): BaseEvent[] {
  const text = `Here it is:\n\`\`\`${fence}\n${body}\n\`\`\`\nDone.`;
  return [
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "msg-1",
      role: "assistant",
    },
    ...chunk(text, 5).map((delta) => ({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "msg-1",
      delta,
    })),
    { type: EventType.TEXT_MESSAGE_END, messageId: "msg-1" },
  ];
}

/** A backend tool result that shows one core document. */
function backendResult(): BaseEvent {
  const message = {
    type: "surface.create",
    surfaceId: "backend-1",
    document: {
      root: "card",
      components: {
        card: { type: "ProductCard", props: { name: "Lamp" } },
      },
    },
  };
  return {
    type: EventType.TOOL_CALL_RESULT,
    messageId: "result-1",
    toolCallId: "lookup-1",
    content: JSON.stringify({ "standard-ui": [message] }),
  };
}

async function run(
  format: Format,
  script: BaseEvent[],
  options: {
    forwardedProps?: Record<string, unknown>;
    tools?: RunAgentInput["tools"];
    context?: RunAgentInput["context"];
    threads?: StandardUIThreads;
    agentId?: string;
    logger?: { warn: (message: string) => void };
  } = {},
) {
  const agent = new ScriptedAgent([
    { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" },
    ...script,
    { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1" },
  ]);
  const input: RunAgentInput = {
    threadId: "t1",
    runId: "r1",
    state: {},
    messages: [],
    tools: options.tools ?? [],
    context: options.context ?? [],
    forwardedProps: options.forwardedProps ?? uiProps(),
  };
  const middleware = new CopilotKitStandardUIMiddleware({
    format,
    agentId: options.agentId ?? "agent-1",
    threads: options.threads ?? new StandardUIThreads(),
    logger: options.logger ?? { warn: () => undefined },
  });
  const output = await firstValueFrom(
    middleware.run(input, agent).pipe(toArray()),
  );
  return { output, input: agent.lastInput!, middleware };
}

type Run = Awaited<ReturnType<typeof run>>;

function snapshotOf(output: BaseEvent[], surfaceId: string) {
  const snapshot = output.find(
    (e): e is ActivitySnapshotEvent =>
      e.type === EventType.ACTIVITY_SNAPSHOT &&
      e.messageId === `standard-ui:${surfaceId}`,
  );
  if (!snapshot) throw new Error(`no ACTIVITY_SNAPSHOT for ${surfaceId}`);
  return snapshot;
}

/** The surface as the thread holds it at the end of the run. */
function surfaceOf({ middleware }: Run, surfaceId: string) {
  const content = middleware.encoder("t1").content(surfaceId);
  if (!content) throw new Error(`the thread has no surface ${surfaceId}`);
  return content;
}

/** The components of the surface, without their ids. */
function componentsOf(result: Run, surfaceId: string) {
  return Object.values(surfaceOf(result, surfaceId).document?.components ?? {});
}

const productCard = expect.objectContaining({
  type: "ProductCard",
  props: expect.objectContaining({ name: "Lamp" }),
});

function guideOf(input: RunAgentInput) {
  return input.context.find(
    (c) => c.description === GENERATIVE_UI_CONTEXT_DESCRIPTION,
  )?.value;
}

function streamedArgs(output: BaseEvent[], toolCallId: string) {
  return output
    .filter(
      (e) => e.type === EventType.TOOL_CALL_ARGS && e.toolCallId === toolCallId,
    )
    .map((e) => e.delta)
    .join("");
}

describe.each(libraries)(
  "CopilotKitStandardUIMiddleware with $name",
  (library) => {
    it("shows a render_ui call as a standard-ui surface", async () => {
      const result = await run(library.format, renderCall(library.args));

      const snapshot = snapshotOf(result.output, "call-1");
      expect(snapshot.activityType).toBe("standard-ui");
      expect(snapshot.content).toMatchObject({
        surfaceId: "call-1",
        target: "chat",
        catalog: { id: "shop" },
        options: { syncData: "always" },
      });
      expect(surfaceOf(result, "call-1").status).toBe("ready");
      expect(componentsOf(result, "call-1")).toContainEqual(productCard);
    });

    it("edits the same surface across runs with the id from the tool result", async () => {
      const threads = new StandardUIThreads();
      const first = await run(library.format, renderCall(library.args), {
        threads,
      });
      const result = first.output.find(
        (e) => e.type === EventType.TOOL_CALL_RESULT,
      );
      const { surfaceId } = JSON.parse(String(result?.content));
      const edit = JSON.stringify({
        surfaceId,
        ...JSON.parse(library.args.replace("Lamp", "Desk")),
      });
      const second = await run(library.format, renderCall(edit, "call-2"), {
        threads,
      });
      expect(second.middleware.encoder("t1").content("call-2")).toBeUndefined();
      expect(componentsOf(second, surfaceId)).toContainEqual(
        expect.objectContaining({
          type: "ProductCard",
          props: expect.objectContaining({ name: "Desk" }),
        }),
      );
      expect(surfaceOf(second, surfaceId).status).toBe("ready");
    });

    it("tells a markdown-transport run to write its fence", async () => {
      const { input } = await run(library.format, [], {
        forwardedProps: markdownProps(),
      });

      expect(guideOf(input)).toContain(
        `write it in a code fence that opens with the line \`\`\`${library.fence} and closes`,
      );
    });

    it("shows a fence of its language as a standard-ui surface", async () => {
      const result = await run(
        library.format,
        fencedText(library.fence, library.fenced),
        { forwardedProps: markdownProps() },
      );

      const snapshot = snapshotOf(result.output, "msg-1");
      expect(snapshot.activityType).toBe("standard-ui");
      expect(snapshot.content).toMatchObject({
        target: "chat",
        options: { syncData: "always" },
      });
      expect(surfaceOf(result, "msg-1").status).toBe("ready");
      expect(componentsOf(result, "msg-1")).toContainEqual(productCard);
    });

    it("shows the standard-ui messages of a backend tool result", async () => {
      const result = await run(library.format, [backendResult()]);

      const snapshot = snapshotOf(result.output, "backend-1");
      expect(snapshot.activityType).toBe("standard-ui");
      expect(componentsOf(result, "backend-1")).toContainEqual(productCard);
    });
  },
);

describe("StandardUIThreads", () => {
  it("keeps one encoder for each agent and thread", () => {
    const threads = new StandardUIThreads();
    const first = threads.encoder("agent-1", "t1");

    expect(threads.encoder("agent-1", "t1")).toBe(first);
    expect(threads.encoder("agent-2", "t1")).not.toBe(first);
    expect(threads.encoder("agent-1", "t2")).not.toBe(first);
  });

  it("drops the thread used the longest time ago past 1000 threads", () => {
    const threads = new StandardUIThreads();
    const first = threads.encoder("agent-1", "thread-0");
    const second = threads.encoder("agent-1", "thread-1");
    // Use the first thread again, so the second is now the oldest.
    threads.encoder("agent-1", "thread-0");
    for (let i = 2; i <= 1000; i++) threads.encoder("agent-1", `thread-${i}`);

    expect(threads.encoder("agent-1", "thread-0")).toBe(first);
    expect(threads.encoder("agent-1", "thread-1")).not.toBe(second);
  });
});

describe("CopilotKitStandardUIMiddleware", () => {
  // The render_ui args of these tests are A2UI 1.0 messages.
  const format = a2uiFromCatalog({ inferenceFormat: "json" });

  it("replaces legacy client Markdown instructions with the Express guide", async () => {
    const { input } = await run(a2uiFromCatalog(), [], {
      forwardedProps: markdownProps(),
      context: [
        {
          description: GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
          value: "Write a2ui fences",
        },
        {
          description: GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
          value: "Old schema",
        },
        { description: "app", value: "Keep me" },
      ],
    });
    expect(input.context).toHaveLength(2);
    expect(input.context[0]).toEqual({ description: "app", value: "Keep me" });
    expect(guideOf(input)).toContain("ProductCard(name)");
  });

  it("teaches Express signatures and reports compiler errors to the agent", async () => {
    const { input, output } = await run(
      a2uiFromCatalog(),
      renderCall(JSON.stringify({ ui: "root = Unknown(" })),
    );
    expect(guideOf(input)).toContain("ProductCard(name)");
    expect(guideOf(input)).toContain("Grammar Rules");
    expect(guideOf(input)).not.toContain("Write a JSON array");
    const result = output.find((e) => e.type === EventType.TOOL_CALL_RESULT);
    expect(JSON.parse(String(result?.content))).toMatchObject({
      status: "failed",
      issues: [expect.objectContaining({ code: "PARSE_ERROR" })],
    });
  });

  it("reverts a malformed edit instead of replacing the previous document", async () => {
    const threads = new StandardUIThreads();
    const first = await run(
      format,
      renderCall(JSON.stringify({ messages: a2uiMessages })),
      { threads },
    );
    const original = surfaceOf(first, "call-1").document;
    const next = await run(
      format,
      renderCall('{"surfaceId":"call-1","messages":[', "call-2"),
      { threads },
    );
    expect(surfaceOf(next, "call-1").document).toEqual(original);
    expect(surfaceOf(next, "call-1").revert).toBe(true);
  });

  it("gives a tool-transport run the render tool and one guide, in place of the client's", async () => {
    const { input } = await run(format, [], {
      tools: [{ name: "render_ui", description: "client", parameters: {} }],
    });

    const renderTools = input.tools.filter((t) => t.name === "render_ui");
    expect(renderTools).toHaveLength(1);
    expect(renderTools[0].description).toBe("Shows UI to the user.");
    expect(Object.keys(renderTools[0].parameters.properties)).toEqual([
      "surfaceId",
      "messages",
    ]);
    expect(guideOf(input)).toContain("To edit a surface");
  });

  it("gives the render tool only the top level of the adapter schema", async () => {
    const { input } = await run(format, []);

    const tool = input.tools.find((t) => t.name === "render_ui");
    expect(tool?.parameters).toEqual({
      type: "object",
      description: expect.any(String),
      properties: {
        surfaceId: expect.objectContaining({ type: "string" }),
        messages: { type: "array", items: {} },
      },
      required: ["messages"],
    });
  });

  it("gives a text language a string arg named ui", async () => {
    const openui = libraries.find((l) => l.name === "OpenUI")!.format;
    const { input } = await run(openui, []);

    const tool = input.tools.find((t) => t.name === "render_ui");
    expect(tool?.parameters.properties).toEqual({
      surfaceId: expect.objectContaining({ type: "string" }),
      ui: { type: "string", description: expect.any(String) },
    });
  });

  it("gives a markdown-transport run no render tool, and a guide that names the fence", async () => {
    const { input } = await run(format, [], {
      forwardedProps: markdownProps(),
    });

    expect(input.tools).toEqual([]);
    expect(guideOf(input)).toContain("```a2ui");
    expect(guideOf(input)).not.toContain("render_ui");
  });

  it("gives a markdown run of another language no a2ui fence and no vendor fence", async () => {
    const openui = libraries.find((l) => l.name === "OpenUI")!.format;
    const { input } = await run(openui, [], {
      forwardedProps: markdownProps(),
    });

    expect(guideOf(input)).not.toContain("```a2ui");
    expect(guideOf(input)).not.toContain("```openui");
  });

  it("does not read a fence named after the vendor of another language", async () => {
    const openui = libraries.find((l) => l.name === "OpenUI")!.format;
    const result = await run(openui, fencedText("openui", openuiProgram), {
      forwardedProps: markdownProps(),
    });

    expect(() => snapshotOf(result.output, "msg-1")).toThrow();
  });

  it("reads an A2UI fence written as ui language too", async () => {
    const result = await run(
      format,
      fencedText(
        'ui language="application/a2ui+json"',
        JSON.stringify({ messages: a2uiMessages }),
      ),
      { forwardedProps: markdownProps() },
    );

    expect(componentsOf(result, "msg-1")).toContainEqual(productCard);
  });

  it("adds no tool and no guide without an envelope, and still shows backend tool results", async () => {
    const result = await run(format, [backendResult()], {
      forwardedProps: {},
    });

    expect(result.input.tools).toEqual([]);
    expect(result.input.context).toEqual([]);
    expect(componentsOf(result, "backend-1")).toContainEqual(productCard);
  });

  describe("a run without the client's catalog (includeCatalog: false)", () => {
    const hashbrown = libraries.find((l) => l.name === "Hashbrown")!;

    it("warns and adds no tool when the format builds its adapter from the client's catalog", async () => {
      const logger = { warn: vi.fn() };
      const result = await run(format, [backendResult()], {
        forwardedProps: noCatalogProps(),
        agentId: "shop-agent",
        logger,
      });

      expect(result.input.tools).toEqual([]);
      expect(result.input.context).toEqual([]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message] = logger.warn.mock.calls[0];
      expect(message).toContain('Agent "shop-agent"');
      expect(message).toContain("includeCatalog: false");
      expect(message).toContain(
        "but generativeUI.format builds its adapter from that catalog",
      );
      expect(message).toContain("no render_ui tool");
      expect(message).toContain("Backend tool results still show.");
      expect(message).toContain("a Standard UI adapter with its own catalog");
      expect(message).toContain("remove includeCatalog: false from the client");
      // Backend tool results still show.
      expect(componentsOf(result, "backend-1")).toContainEqual(productCard);
    });

    it("warns once for each agent of a runtime", async () => {
      const logger = { warn: vi.fn() };
      const threads = new StandardUIThreads();
      const options = { forwardedProps: noCatalogProps(), threads, logger };

      await run(format, [], options);
      await run(format, [], options);
      expect(logger.warn).toHaveBeenCalledTimes(1);

      await run(format, [], { ...options, agentId: "other-agent" });
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn.mock.calls[1][0]).toContain('Agent "other-agent"');

      await run(format, [], { ...options, threads: new StandardUIThreads() });
      expect(logger.warn).toHaveBeenCalledTimes(3);
    });

    it("gives the render tool and shows its surfaces with an adapter that has its own catalog", async () => {
      const logger = { warn: vi.fn() };
      const result = await run(hashbrown.format, renderCall(hashbrown.args), {
        forwardedProps: noCatalogProps(),
        logger,
      });

      expect(result.input.tools.map((t) => t.name)).toEqual(["render_ui"]);
      expect(guideOf(result.input)).toContain("Call render_ui");
      expect(snapshotOf(result.output, "call-1").content).toMatchObject({
        surfaceId: "call-1",
        target: "chat",
        catalog: { id: "shop" },
      });
      expect(componentsOf(result, "call-1")).toContainEqual(productCard);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("adds no tool and no guide, and does not warn, on the markdown transport", async () => {
      const logger = { warn: vi.fn() };
      for (const library of [format, hashbrown.format]) {
        const { input } = await run(library, [], {
          forwardedProps: noCatalogProps("markdown"),
          logger,
        });

        expect(input.tools).toEqual([]);
        expect(input.context).toEqual([]);
      }
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("does not warn when the client sends its catalog", async () => {
      const logger = { warn: vi.fn() };
      const { input } = await run(format, [], { logger });

      expect(input.tools.map((t) => t.name)).toEqual(["render_ui"]);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("targets", () => {
    const args = JSON.stringify({ messages: a2uiMessages });

    it("puts the target first in the render_ui parameters when the app has more than chat", async () => {
      const { input } = await run(format, [], {
        forwardedProps: sidebarProps(),
      });

      const tool = input.tools.find((t) => t.name === "render_ui");
      expect(Object.keys(tool?.parameters.properties)).toEqual([
        "target",
        "surfaceId",
        "messages",
      ]);
      expect(tool?.parameters.properties.target.enum).toEqual([
        "chat",
        "sidebar",
      ]);
      expect(tool?.parameters.required).toEqual(["target", "messages"]);
      expect(guideOf(input)).toContain(
        "- sidebar (a named area of the app): The right panel",
      );
    });

    it("reads the target from the args, and the client still gets the args as the model wrote them", async () => {
      const targeted = `{"target":"sidebar",${args.slice(1)}`;
      const result = await run(format, renderCall(targeted), {
        forwardedProps: sidebarProps(),
      });

      expect(snapshotOf(result.output, "call-1").content).toMatchObject({
        target: "sidebar",
      });
      expect(componentsOf(result, "call-1")).toContainEqual(productCard);
      expect(streamedArgs(result.output, "call-1")).toBe(targeted);
    });

    it("preserves the original named target when editing", async () => {
      const options = {
        threads: new StandardUIThreads(),
        forwardedProps: sidebarProps(),
      };
      await run(
        format,
        renderCall(`{"target":"sidebar",${args.slice(1)}`),
        options,
      );
      const edit =
        `{"target":"sidebar","surfaceId":"call-1",${args.slice(1)}`.replace(
          "Lamp",
          "Desk",
        );
      const next = await run(format, renderCall(edit, "call-2"), options);
      expect(surfaceOf(next, "call-1").target).toBe("sidebar");
      expect(componentsOf(next, "call-1")[0]?.props).toMatchObject({
        name: "Desk",
      });
      expect(streamedArgs(next.output, "call-2")).toBe(edit);
    });

    it("shows the surface in chat when the args have no target", async () => {
      const result = await run(format, renderCall(args), {
        forwardedProps: sidebarProps(),
      });

      expect(snapshotOf(result.output, "call-1").content).toMatchObject({
        target: "chat",
      });
      expect(componentsOf(result, "call-1")).toContainEqual(productCard);
      expect(streamedArgs(result.output, "call-1")).toBe(args);
    });

    it("still ends a call whose args stop inside the target", async () => {
      const result = await run(format, renderCall('{"target":"side'), {
        forwardedProps: sidebarProps(),
      });

      const toolResult = result.output.find(
        (e) =>
          e.type === EventType.TOOL_CALL_RESULT && e.toolCallId === "call-1",
      );
      expect(JSON.parse(String(toolResult?.content))).toMatchObject({
        status: "failed",
      });
      expect(streamedArgs(result.output, "call-1")).toBe('{"target":"side');
    });

    it("shows the surface in chat when the target is not a target of the app", async () => {
      const targeted = `{"target":"footer",${args.slice(1)}`;
      const result = await run(format, renderCall(targeted), {
        forwardedProps: sidebarProps(),
      });

      expect(snapshotOf(result.output, "call-1").content).toMatchObject({
        target: "chat",
      });
      expect(componentsOf(result, "call-1")).toContainEqual(productCard);
    });
  });

  it("adds the activities of an earlier run to a later snapshot, after the message that made each one", async () => {
    const threads = new StandardUIThreads();
    await run(format, renderCall(JSON.stringify({ messages: a2uiMessages })), {
      threads,
    });
    const history: Message[] = [
      { id: "u1", role: "user", content: "Show a lamp" },
      {
        id: "a1",
        role: "assistant",
        toolCalls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "render_ui", arguments: "{}" },
          },
        ],
      },
      { id: "tool-1", role: "tool", toolCallId: "call-1", content: "{}" },
      { id: "a2", role: "assistant", content: "Here is the lamp." },
    ];

    const { output } = await run(
      format,
      [{ type: EventType.MESSAGES_SNAPSHOT, messages: history }],
      { threads },
    );

    const snapshot = output.find(
      (e): e is MessagesSnapshotEvent => e.type === EventType.MESSAGES_SNAPSHOT,
    );
    expect(snapshot?.messages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "standard-ui:call-1",
      "tool-1",
      "a2",
    ]);
    expect(snapshot?.messages[2]).toMatchObject({
      role: "activity",
      activityType: "standard-ui",
      content: { surfaceId: "call-1", status: "ready" },
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { createAgent, tool } from "langchain";

import { copilotkitMiddleware } from "../middleware";

const call = (name: string, id: string) => ({ name, id, args: {} });

const turn = (
  id: string | undefined,
  ...toolCalls: ReturnType<typeof call>[]
) =>
  new AIMessage({
    id,
    content: toolCalls.length ? "" : "done",
    tool_calls: toolCalls,
  });

class ScriptedModel extends FakeListChatModel {
  constructor(private script: AIMessage[]) {
    super({ responses: [""] });
  }

  bindTools() {
    return this as any;
  }

  async _generate() {
    const message = this.script.shift();
    if (!message) throw new Error("model called more often than scripted");
    return { generations: [{ text: "", message }] };
  }

  async *_streamResponseChunks(): AsyncGenerator<ChatGenerationChunk> {
    const { generations } = await this._generate();
    const { id, content, tool_calls } = generations[0].message;
    yield new ChatGenerationChunk({
      text: "",
      message: new AIMessageChunk({ id, content, tool_calls }),
    });
  }
}

const createThread = () => {
  const checkpointer = new MemorySaver();
  const config = { configurable: { thread_id: "thread-1" } };
  const actions = ["F1", "F2", "F3"].map((name) => ({ name, parameters: {} }));

  const agentFor = (script: AIMessage[], backend = async () => "ok") =>
    createAgent({
      model: new ScriptedModel(script),
      tools: [tool(backend, { name: "B1", schema: z.object({}) })],
      middleware: [copilotkitMiddleware],
      checkpointer,
    });

  const read = async () =>
    (await agentFor([]).graph.getState(config)).values as {
      messages: BaseMessage[];
      copilotkit: Record<string, unknown>;
    };

  return {
    config,
    read,
    agentFor,
    run: async (
      script: AIMessage[],
      messages: BaseMessage[],
      backend?: () => Promise<string>,
    ) => {
      const saved = (await read()).copilotkit;
      await agentFor(script, backend).invoke(
        { messages, copilotkit: { ...saved, actions } } as any,
        config,
      );
    },
  };
};

const toolCallsByMessage = (messages: BaseMessage[]) =>
  Object.fromEntries(
    messages
      .filter((message) => AIMessage.isInstance(message))
      .map(({ id, tool_calls }) => [id, tool_calls?.map((c) => c.id)]),
  );

const failingBackend = async () => {
  throw new Error("backend down");
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("frontend tool calls intercepted in several turns of one run", () => {
  it.each([
    {
      name: "one mixed turn",
      script: [turn("ai-1", call("F1", "f1"), call("B1", "b1")), turn("ai-2")],
      expected: { "ai-1": ["b1", "f1"], "ai-2": [] },
    },
    {
      name: "a mixed turn, then a frontend only turn",
      script: [
        turn("ai-1", call("F1", "f1"), call("B1", "b1")),
        turn("ai-2", call("F2", "f2")),
      ],
      expected: { "ai-1": ["b1", "f1"], "ai-2": ["f2"] },
    },
    {
      name: "three mixed turns with backend only turns between them",
      script: [
        turn("ai-1", call("F1", "f1"), call("B1", "b1")),
        turn("ai-2", call("B1", "b2")),
        turn("ai-3", call("F2", "f2"), call("B1", "b3")),
        turn("ai-4", call("B1", "b4")),
        turn("ai-5", call("F3", "f3"), call("B1", "b5")),
        turn("ai-6"),
      ],
      expected: {
        "ai-1": ["b1", "f1"],
        "ai-2": ["b2"],
        "ai-3": ["b3", "f2"],
        "ai-4": ["b4"],
        "ai-5": ["b5", "f3"],
        "ai-6": [],
      },
    },
  ])("restores every call after $name", async ({ script, expected }) => {
    const thread = createThread();

    await thread.run(script, [new HumanMessage("go")]);

    const { messages, copilotkit } = await thread.read();
    expect(toolCallsByMessage(messages)).toEqual(expected);
    expect(copilotkit.interceptedToolCalls).toBeUndefined();
    expect(copilotkit.originalAIMessageId).toBeUndefined();
    expect(copilotkit.earlierInterceptions).toBeUndefined();
  });

  it("shows the model each frontend result right after its own call", async () => {
    const seen: BaseMessage[][] = [];
    const messages = [
      new HumanMessage("go"),
      turn("ai-1", call("B1", "b1"), call("F1", "f1")),
      new ToolMessage({ tool_call_id: "b1", content: "ok" }),
      turn("ai-2", call("F2", "f2")),
      new ToolMessage({ tool_call_id: "f1", content: "one" }),
      new ToolMessage({ tool_call_id: "f2", content: "two" }),
      new ToolMessage({ tool_call_id: "unknown", content: "kept" }),
    ];

    await copilotkitMiddleware.wrapModelCall(
      { messages, state: { messages }, tools: [] } as any,
      (async (request: any) => {
        seen.push(request.messages);
        return turn("ai-3");
      }) as any,
    );

    expect(
      seen[0].map((message) =>
        ToolMessage.isInstance(message) ? message.tool_call_id : message.id,
      ),
    ).toEqual([undefined, "ai-1", "b1", "f1", "ai-2", "f2", "unknown"]);
  });

  it("leaves ordered history and results without a call id where they are", async () => {
    let seen: BaseMessage[] = [];
    const messages = [
      new HumanMessage("go"),
      turn("ai-1", call("B1", "b1"), call("F1", "f1"), call("B2", "")),
      new ToolMessage({ tool_call_id: "f1", content: "one" }),
      new ToolMessage({ tool_call_id: "b1", content: "ok" }),
      new HumanMessage("again"),
      new ToolMessage({ tool_call_id: "", content: "unmatched" }),
      turn("ai-2"),
    ];

    await copilotkitMiddleware.wrapModelCall(
      { messages, state: { messages }, tools: [] } as any,
      (async (request: any) => {
        seen = request.messages;
        return turn("ai-3");
      }) as any,
    );

    expect(seen).toEqual(messages);
  });

  const modelInput = async (messages: BaseMessage[]) => {
    let seen: BaseMessage[] = [];
    await copilotkitMiddleware.wrapModelCall(
      { messages, state: { messages }, tools: [] } as any,
      (async (request: any) => {
        seen = request.messages;
        return turn("ai-next");
      }) as any,
    );
    return seen.map((message) => message.id);
  };

  const result = (id: string, tool_call_id: string) =>
    new ToolMessage({ id, tool_call_id, content: "ok" });

  it.each([
    {
      name: "gives each turn its own result when a call id is reused",
      messages: [
        turn("ai-1", call("F1", "call_0"), call("B1", "call_1")),
        result("b1", "call_1"),
        turn("ai-2", call("F2", "call_0")),
        result("f1", "call_0"),
        result("f2", "call_0"),
        new HumanMessage({ id: "h-1", content: "again" }),
      ],
      expected: ["ai-1", "b1", "f1", "ai-2", "f2", "h-1"],
    },
    {
      name: "gives detached results of a reused call id to the turns in order",
      messages: [
        turn("ai-1", call("F1", "call_0")),
        turn("ai-2", call("F2", "call_0")),
        turn("ai-3"),
        result("f1", "call_0"),
        result("f2", "call_0"),
      ],
      expected: ["ai-1", "f1", "ai-2", "f2", "ai-3"],
    },
    {
      name: "does not move a result to an older unanswered call",
      messages: [
        turn("ai-1", call("F1", "call_0")),
        turn("ai-2", call("F2", "call_0")),
        result("f2", "call_0"),
      ],
      expected: ["ai-1", "ai-2", "f2"],
    },
    {
      name: "does not answer a call with a result that came before it",
      messages: [
        turn("ai-1", call("F1", "call_0")),
        turn("ai-2"),
        result("f1", "call_0"),
        turn("ai-3", call("F2", "call_0")),
      ],
      expected: ["ai-1", "f1", "ai-2", "ai-3"],
    },
    {
      name: "keeps a second result for a call next to the first",
      messages: [
        turn("ai-1", call("F1", "f1")),
        result("placeholder", "f1"),
        turn("ai-2"),
        result("real", "f1"),
      ],
      expected: ["ai-1", "placeholder", "real", "ai-2"],
    },
  ])("$name", async ({ messages, expected }) => {
    expect(await modelInput(messages)).toEqual(expected);
  });

  it.each([undefined, ""])(
    "restores calls when the model returns the message id %j",
    async (id) => {
      const thread = createThread();

      await thread.run(
        [
          turn(id, call("F1", "f1"), call("B1", "b1")),
          turn("ai-2", call("F2", "f2")),
        ],
        [new HumanMessage("go")],
      );

      const { messages } = await thread.read();
      expect(Object.values(toolCallsByMessage(messages))).toEqual([
        ["b1", "f1"],
        ["f2"],
      ]);
    },
  );

  it("keeps only the newest interception of a regenerated message", () => {
    const actions = [{ name: "F1" }, { name: "F2" }];
    const first = copilotkitMiddleware.afterModel(
      {
        messages: [turn("ai-1", call("F1", "f1"))],
        copilotkit: { actions },
      } as any,
      {} as any,
    );

    const second = copilotkitMiddleware.afterModel(
      {
        ...first,
        messages: [turn("ai-1", call("F2", "f2"))],
      } as any,
      {} as any,
    );
    const restored = copilotkitMiddleware.afterAgent(second, {} as any);

    expect(toolCallsByMessage(restored.messages)).toEqual({ "ai-1": ["f2"] });
  });

  it("restores a call saved by a release without earlierInterceptions", () => {
    const next = copilotkitMiddleware.afterModel(
      {
        messages: [turn("ai-1"), turn("ai-2", call("F2", "f2"))],
        copilotkit: {
          actions: [{ name: "F2" }],
          interceptedToolCalls: [call("F1", "f1")],
          originalAIMessageId: "ai-1",
        },
      } as any,
      {} as any,
    );
    const restored = copilotkitMiddleware.afterAgent(next, {} as any);

    expect(toolCallsByMessage(restored.messages)).toEqual({
      "ai-1": ["f1"],
      "ai-2": ["f2"],
    });
  });

  it("restores the other calls and warns when a message was removed", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const restored = copilotkitMiddleware.afterAgent(
      {
        messages: [turn("ai-2")],
        copilotkit: {
          earlierInterceptions: [
            {
              interceptedToolCalls: [call("F1", "f1")],
              originalAIMessageId: "ai-1",
            },
          ],
          interceptedToolCalls: [call("F2", "f2")],
          originalAIMessageId: "ai-2",
        },
      } as any,
      {} as any,
    );

    expect(toolCallsByMessage(restored.messages)).toEqual({ "ai-2": ["f2"] });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain("ai-1");
    expect(restored.copilotkit).toEqual({
      earlierInterceptions: [
        {
          interceptedToolCalls: [call("F1", "f1")],
          originalAIMessageId: "ai-1",
        },
      ],
    });
  });

  it("keeps the newest call when only its message was removed", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const restored = copilotkitMiddleware.afterAgent(
      {
        messages: [turn("ai-1")],
        copilotkit: {
          earlierInterceptions: [
            {
              interceptedToolCalls: [call("F1", "f1")],
              originalAIMessageId: "ai-1",
            },
          ],
          interceptedToolCalls: [call("F2", "f2")],
          originalAIMessageId: "ai-2",
        },
      } as any,
      {} as any,
    );

    expect(toolCallsByMessage(restored.messages)).toEqual({ "ai-1": ["f1"] });
    expect(restored.copilotkit).toEqual({
      earlierInterceptions: [
        {
          interceptedToolCalls: [call("F2", "f2")],
          originalAIMessageId: "ai-2",
        },
      ],
    });
  });
});

describe("frontend tool calls that repeat a call id already in the thread", () => {
  const renamed = expect.not.stringMatching(/^call_\d$/);
  const b1 = call("B1", "call_1");

  it.each([
    {
      name: "two turns of one run",
      script: [
        turn("ai-1", call("F1", "call_0"), b1),
        turn("ai-2", call("F2", "call_0")),
      ],
      expected: { "ai-1": ["call_1", "call_0"], "ai-2": [renamed] },
    },
    {
      name: "three turns of one run",
      script: [
        turn("ai-1", call("F1", "call_0"), b1),
        turn("ai-2", call("F2", "call_0"), b1),
        turn("ai-3", call("F3", "call_0")),
      ],
      expected: {
        "ai-1": ["call_1", "call_0"],
        "ai-2": ["call_1", renamed],
        "ai-3": [renamed],
      },
    },
    {
      name: "an earlier backend call",
      script: [
        turn("ai-1", call("B1", "call_0")),
        turn("ai-2", call("F2", "call_0")),
      ],
      expected: { "ai-1": ["call_0"], "ai-2": [renamed] },
    },
    {
      name: "a later backend call",
      script: [
        turn("ai-1", call("F1", "call_0"), b1),
        turn("ai-2", call("B1", "call_0")),
        turn("ai-3"),
      ],
      expected: {
        "ai-1": ["call_1", renamed],
        "ai-2": ["call_0"],
        "ai-3": [],
      },
    },
    {
      name: "a frontend call in the same message",
      script: [turn("ai-1", call("F1", "call_0"), call("F2", "call_0"))],
      expected: { "ai-1": ["call_0", renamed] },
    },
    {
      name: "a backend call in the same message",
      script: [
        turn("ai-1", call("F1", "call_0"), call("B1", "call_0")),
        turn("ai-2"),
      ],
      expected: { "ai-1": ["call_0", renamed], "ai-2": [] },
    },
  ])("get their own id after $name", async ({ script, expected }) => {
    const thread = createThread();

    await thread.run(script, [new HumanMessage("go")]);

    const calls = toolCallsByMessage((await thread.read()).messages);
    expect(calls).toEqual(expected);
    const ids = Object.values(calls).flat();
    const frontendIds = ids.filter((id) => id !== "call_1");
    expect(new Set(frontendIds).size).toBe(frontendIds.length);
  });

  it("get their own id when an earlier run used it", async () => {
    const thread = createThread();
    await thread.run(
      [turn("ai-1", call("F1", "call_0"))],
      [new HumanMessage("go")],
    );

    await thread.run(
      [turn("ai-2", call("F2", "call_0"))],
      [
        new ToolMessage({ tool_call_id: "call_0", content: "shown" }),
        new HumanMessage("again"),
      ],
    );

    expect(toolCallsByMessage((await thread.read()).messages)).toEqual({
      "ai-1": ["call_0"],
      "ai-2": [renamed],
    });
  });

  it("keep the id when the browser already answered them", () => {
    const restored = copilotkitMiddleware.afterAgent(
      {
        messages: [
          turn("ai-1"),
          new ToolMessage({ tool_call_id: "call_0", content: "shown" }),
          turn("ai-2"),
        ],
        copilotkit: {
          earlierInterceptions: [
            {
              interceptedToolCalls: [call("F1", "call_0")],
              originalAIMessageId: "ai-1",
            },
          ],
          interceptedToolCalls: [call("F2", "call_0")],
          originalAIMessageId: "ai-2",
        },
      } as any,
      {} as any,
    );

    expect(toolCallsByMessage(restored.messages)).toEqual({
      "ai-1": ["call_0"],
      "ai-2": [renamed],
    });
  });

  it.each([
    { type: "tool_use", idKey: "id", metadata: {} },
    { type: "function_call", idKey: "call_id", metadata: {} },
    { type: "tool_call", idKey: "id", metadata: { output_version: "v1" } },
  ])(
    "get the same new id in their $type content block",
    ({ type, idKey, metadata }) => {
      const names = ["F1", "B1", "F1", "F2"];
      const calls = names.map((name) => call(name, "call_0"));
      const message = new AIMessage({
        id: "ai-1",
        content: [
          { type: "text", text: "on it" },
          ...names.map((name) => ({ type, name, [idKey]: "call_0" })),
        ],
        tool_calls: calls,
        response_metadata: metadata,
      });

      const restored = copilotkitMiddleware.afterAgent(
        {
          messages: [
            message,
            new ToolMessage({
              tool_call_id: "call_0",
              name: "B1",
              content: "ok",
            }),
          ],
          copilotkit: {
            interceptedToolCalls: calls.filter(({ name }) => name !== "B1"),
            originalAIMessageId: "ai-1",
          },
        } as any,
        {} as any,
      );

      const [{ content, tool_calls }] = restored.messages;
      const idsByName = (entries: any[], key: string) =>
        ["B1", "F1", "F2"].map((name) =>
          entries.filter((entry) => entry.name === name).map((e) => e[key]),
        );
      expect(content[0]).toEqual({ type: "text", text: "on it" });
      expect(idsByName(content, idKey)).toEqual(idsByName(tool_calls, "id"));
      expect(idsByName(tool_calls, "id")).toEqual([
        ["call_0"],
        [renamed, renamed],
        [renamed],
      ]);
      expect(new Set(tool_calls.map((c: any) => c.id)).size).toBe(4);
    },
  );
});

describe("interceptions left behind by a run that did not finish", () => {
  const failRun = async () => {
    const thread = createThread();
    await expect(
      thread.run(
        [turn("ai-1", call("F1", "f1"), call("B1", "b1"))],
        [new HumanMessage({ id: "h-1", content: "go" })],
        failingBackend,
      ),
    ).rejects.toThrow("backend down");
    expect((await thread.read()).copilotkit.originalAIMessageId).toBe("ai-1");
    return thread;
  };

  it.each([
    { name: "answers with text", script: turn("ai-2"), expected: [] },
    {
      name: "calls a frontend tool",
      script: turn("ai-2", call("F2", "f2")),
      expected: ["f2"],
    },
  ])("do not reach a next run that $name", async ({ script, expected }) => {
    const thread = await failRun();

    await thread.run(
      [script],
      [
        new ToolMessage({ tool_call_id: "b1", content: "failed" }),
        new HumanMessage("again"),
      ],
    );

    const { messages, copilotkit } = await thread.read();
    expect(toolCallsByMessage(messages)).toEqual({
      "ai-1": ["b1"],
      "ai-2": expected,
    });
    expect(copilotkit.actions).toHaveLength(3);
  });

  it("are restored when the client already answered them", async () => {
    const thread = await failRun();

    await thread.run(
      [turn("ai-2")],
      [
        new ToolMessage({ tool_call_id: "b1", content: "failed" }),
        new ToolMessage({ tool_call_id: "f1", content: "shown" }),
      ],
    );

    const { messages } = await thread.read();
    expect(toolCallsByMessage(messages)).toEqual({
      "ai-1": ["b1", "f1"],
      "ai-2": [],
    });
  });

  it("are not added twice when the client sends the full message again", async () => {
    const thread = await failRun();

    await thread.run(
      [turn("ai-2")],
      [
        turn("ai-1", call("F1", "f1"), call("B1", "b1")),
        new ToolMessage({ tool_call_id: "f1", content: "shown" }),
        new ToolMessage({ tool_call_id: "b1", content: "failed" }),
      ],
    );

    const { messages } = await thread.read();
    expect(toolCallsByMessage(messages)["ai-1"]).toEqual(["f1", "b1"]);
  });

  it("are removed when the client sends the full message without an answer", async () => {
    const thread = await failRun();

    await thread.run(
      [turn("ai-2")],
      [
        turn("ai-1", call("F1", "f1"), call("B1", "b1")),
        new ToolMessage({ tool_call_id: "b1", content: "failed" }),
      ],
    );

    const { messages } = await thread.read();
    expect(toolCallsByMessage(messages)["ai-1"]).toEqual(["b1"]);
  });

  it("are not answered by the result of an earlier turn that used the same call id", async () => {
    const thread = createThread();
    await thread.run(
      [turn("ai-1", call("F1", "call_0"))],
      [new HumanMessage("go")],
    );
    await expect(
      thread.run(
        [turn("ai-2", call("F2", "call_0"), call("B1", "call_1"))],
        [
          new ToolMessage({ tool_call_id: "call_0", content: "shown" }),
          new HumanMessage("again"),
        ],
        failingBackend,
      ),
    ).rejects.toThrow("backend down");

    await thread.run(
      [turn("ai-3")],
      [
        new ToolMessage({ tool_call_id: "call_1", content: "failed" }),
        new HumanMessage("once more"),
      ],
    );

    const { messages } = await thread.read();
    expect(toolCallsByMessage(messages)).toEqual({
      "ai-1": ["call_0"],
      "ai-2": ["call_1"],
      "ai-3": [],
    });
  });

  it("are all restored when two turns reused one call id and both were answered", () => {
    const settled = copilotkitMiddleware.beforeAgent(
      {
        messages: [
          turn("ai-1"),
          turn("ai-2"),
          new ToolMessage({ tool_call_id: "call_0", content: "one" }),
          new ToolMessage({ tool_call_id: "call_0", content: "two" }),
        ],
        copilotkit: {
          earlierInterceptions: [
            {
              interceptedToolCalls: [call("F1", "call_0")],
              originalAIMessageId: "ai-1",
            },
          ],
          interceptedToolCalls: [call("F2", "call_0")],
          originalAIMessageId: "ai-2",
        },
      } as any,
      {} as any,
    );

    expect(toolCallsByMessage(settled.messages)).toEqual({
      "ai-1": ["call_0"],
      "ai-2": ["call_0"],
    });
  });

  it.each([
    { type: "tool_use", idKey: "id", metadata: {} },
    { type: "function_call", idKey: "call_id", metadata: {} },
    { type: "tool_call", idKey: "id", metadata: { output_version: "v1" } },
  ])(
    "lose their $type content block when they are dropped",
    ({ type, idKey, metadata }) => {
      const calls = [call("F1", "call_0"), call("B1", "call_0")];
      const settled = copilotkitMiddleware.beforeAgent(
        {
          messages: [
            new AIMessage({
              id: "ai-1",
              content: [
                { type: "text", text: "on it" },
                ...calls.map(({ id, name }) => ({ type, name, [idKey]: id })),
              ],
              tool_calls: calls,
              response_metadata: metadata,
            }),
            new ToolMessage({
              tool_call_id: "call_0",
              name: "B1",
              content: "ok",
            }),
          ],
          copilotkit: {
            interceptedToolCalls: [calls[0]],
            originalAIMessageId: "ai-1",
          },
        } as any,
        {} as any,
      );

      const [{ content, tool_calls }] = settled.messages;
      expect(tool_calls.map((c: any) => c.name)).toEqual(["B1"]);
      expect(content.map((block: any) => block.name ?? block.text)).toEqual([
        "on it",
        "B1",
      ]);
    },
  );

  const shared = [call("F1", "call_0"), call("B1", "call_0")];

  it.each([
    {
      name: "results that name both calls",
      calls: shared,
      answers: ["B1", "F1"],
      expected: ["F1", "B1"],
    },
    {
      name: "two results without names",
      calls: shared,
      answers: [undefined, undefined],
      expected: ["F1", "B1"],
    },
    {
      name: "a backend result and one without a name",
      calls: shared,
      answers: [undefined, "B1"],
      expected: ["F1", "B1"],
    },
    {
      name: "only a frontend result",
      calls: shared,
      answers: ["F1"],
      expected: ["F1", "B1"],
    },
    {
      name: "only a backend result",
      calls: shared,
      answers: ["B1"],
      expected: ["B1"],
    },
    {
      name: "a backend result sent twice",
      calls: shared,
      answers: ["B1", "B1"],
      expected: ["B1"],
    },
    {
      name: "only one result without a name",
      calls: shared,
      answers: [undefined],
      expected: ["B1"],
    },
    {
      name: "one result for two calls to the same tool",
      calls: [call("F1", "call_0"), call("F1", "call_0")],
      answers: ["F1"],
      expected: ["F1"],
    },
  ])(
    "keep what was answered when calls share an id and there is $name",
    ({ calls, answers, expected }) => {
      const settled = copilotkitMiddleware.beforeAgent(
        {
          messages: [
            turn("ai-1", ...calls),
            ...answers.map(
              (name) =>
                new ToolMessage({
                  tool_call_id: "call_0",
                  name,
                  content: "ok",
                }),
            ),
          ],
          copilotkit: {
            interceptedToolCalls: calls.filter(({ name }) => name !== "B1"),
            originalAIMessageId: "ai-1",
          },
        } as any,
        {} as any,
      );

      expect(settled.messages[0].tool_calls.map((c: any) => c.name)).toEqual(
        expected,
      );
    },
  );

  it.each([
    { name: "first", calls: shared },
    { name: "last", calls: [...shared].toReversed() },
  ])(
    "are kept when the backend result comes late and the frontend call is $name",
    ({ calls }) => {
      const settled = copilotkitMiddleware.beforeAgent(
        {
          messages: [
            turn("ai-1", ...calls),
            new ToolMessage({ tool_call_id: "call_0", content: "shown" }),
            new HumanMessage("again"),
            new ToolMessage({
              tool_call_id: "call_0",
              name: "B1",
              content: "ok",
            }),
          ],
          copilotkit: {
            interceptedToolCalls: [shared[0]],
            originalAIMessageId: "ai-1",
          },
        } as any,
        {} as any,
      );

      expect(toolCallsByMessage(settled.messages)).toEqual({
        "ai-1": ["call_0", "call_0"],
      });
    },
  );

  it("keep the older call when a late result names it", () => {
    const settled = copilotkitMiddleware.beforeAgent(
      {
        messages: [
          turn("ai-1"),
          turn("ai-2"),
          new ToolMessage({
            tool_call_id: "call_0",
            name: "F1",
            content: "shown",
          }),
        ],
        copilotkit: {
          earlierInterceptions: [
            {
              interceptedToolCalls: [call("F1", "call_0")],
              originalAIMessageId: "ai-1",
            },
          ],
          interceptedToolCalls: [call("F2", "call_0")],
          originalAIMessageId: "ai-2",
        },
      } as any,
      {} as any,
    );

    expect(toolCallsByMessage(settled.messages)).toEqual({
      "ai-1": ["call_0"],
      "ai-2": [],
    });
  });

  it("survive when the same run resumes from its checkpoint", async () => {
    const thread = await failRun();

    await thread
      .agentFor([turn("ai-2", call("F2", "f2"))])
      .graph.invoke(null, thread.config);

    const { messages } = await thread.read();
    expect(toolCallsByMessage(messages)).toEqual({
      "ai-1": ["b1", "f1"],
      "ai-2": ["f2"],
    });
  });
});

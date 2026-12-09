import { describe, expect, it } from "vitest";
import type { AssistantMessage, Message, ToolMessage } from "@ag-ui/core";
import {
  countFailedToolCalls,
  formatReasoningDuration,
  formatToolNames,
  formatWorkDuration,
  getArgumentPreview,
  getLatestTurnKey,
  getToolCallLayouts,
  getToolCallPreview,
  getToolCallRendererNames,
  getToolCallGroupState,
  getToolCallRowStatus,
  toolCallAppearance,
  getTurnWork,
  getWorkOpenState,
  isTurnWorkOpen,
  pluralize,
  recordWorkTime,
  stringifyToolCallAttr,
  stringifyToolCallPayload,
} from "../tool-call-layout";
import type {
  ToolCallEntry,
  ToolCallRendererNames,
  ToolCallSegment,
  WorkTime,
} from "../tool-call-layout";

const question: Message = { id: "u1", role: "user", content: "Why?" };

const callMessage = (
  id: string,
  name = "run_command",
  args = JSON.stringify({ command: `cmd ${id}` }),
): AssistantMessage => ({
  id: `m-${id}`,
  role: "assistant",
  content: "",
  toolCalls: [{ id, type: "function", function: { name, arguments: args } }],
});

const result = (id: string, error?: string): ToolMessage => ({
  id: `r-${id}`,
  role: "tool",
  toolCallId: id,
  content: "ok",
  ...(error ? { error } : {}),
});

const say = (id: string, content: string): Message => ({
  id,
  role: "assistant",
  content,
});

const think = (id: string, content: string): Message => ({
  id,
  role: "reasoning",
  content,
});

const entry = (
  id: string,
  name = "run_command",
  toolMessage?: ToolMessage,
): ToolCallEntry => ({
  toolCall: callMessage(id, name).toolCalls![0]!,
  toolMessage,
});

/** A wildcard that groups, plus `weather` with a renderer of its own. */
const names: ToolCallRendererNames = {
  named: new Set(["weather"]),
  groupedNames: new Set(),
  wildcard: true,
  wildcardGroups: true,
};

const layoutsOf = (messages: Message[], renderers = names) =>
  getToolCallLayouts(messages, messages, renderers);

/** Each segment as `kind:id,id`, so a test reads the shape in one line. */
const describeSegments = (segments: readonly ToolCallSegment[]) =>
  segments.map((segment) =>
    segment.kind === "group"
      ? `group:${segment.calls.map((call) => call.toolCall.id).join(",")}`
      : `call:${segment.call.toolCall.id}${segment.rendered ? "" : "(none)"}`,
  );

const shapeOf = (messages: Message[], renderers = names) => {
  const layouts = layoutsOf(messages, renderers);
  return Object.fromEntries(
    [...layouts].map(([id, layout]) => [id, describeSegments(layout.segments)]),
  );
};

const summarize = (result: ToolCallRendererNames) => ({
  named: [...result.named].sort(),
  groupedNames: [...result.groupedNames].sort(),
  wildcard: result.wildcard,
  wildcardGroups: result.wildcardGroups,
});

describe("getToolCallLayouts", () => {
  it("groups calls made in a row across messages, owned by the first", () => {
    const messages = [
      question,
      callMessage("a"),
      result("a"),
      callMessage("b"),
      result("b"),
    ];
    const layouts = layoutsOf(messages);

    expect(layouts.get("m-a")!.segments[0]).toMatchObject({
      kind: "group",
      trailing: true,
    });
    expect(shapeOf(messages)).toEqual({ "m-a": ["group:a,b"], "m-b": [] });
  });

  it("starts a new group after text or a call with its own renderer", () => {
    const messages = [
      question,
      callMessage("a"),
      say("t", "Checking more."),
      callMessage("b"),
      callMessage("w", "weather"),
      callMessage("c"),
    ];
    expect(shapeOf(messages)).toEqual({
      "m-a": ["group:a"],
      t: [],
      "m-b": ["group:b"],
      "m-w": ["call:w"],
      "m-c": ["group:c"],
    });
  });

  it("closes the group at a user message and marks only the last group trailing", () => {
    const messages = [
      question,
      callMessage("a"),
      { id: "u2", role: "user", content: "And?" } satisfies Message,
      callMessage("b"),
    ];
    const layouts = layoutsOf(messages);
    expect(layouts.get("m-a")!.segments[0]).toMatchObject({ trailing: false });
    expect(layouts.get("m-b")!.segments[0]).toMatchObject({ trailing: true });
  });

  it("keeps a call with no renderer out of the group without splitting it", () => {
    const noWildcard: ToolCallRendererNames = {
      named: new Set(["search"]),
      groupedNames: new Set(["search"]),
      wildcard: false,
      wildcardGroups: false,
    };
    const messages = [
      question,
      callMessage("a", "search"),
      callMessage("x", "unknown"),
      callMessage("b", "search"),
    ];
    expect(shapeOf(messages, noWildcard)).toEqual({
      "m-a": ["group:a,b"],
      "m-x": ["call:x(none)"],
      "m-b": [],
    });
  });

  it("keeps a call repeated while streaming at its first position, with its last arguments", () => {
    const message: AssistantMessage = {
      id: "m-1",
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "a", type: "function", function: { name: "x", arguments: "{" } },
        { id: "b", type: "function", function: { name: "y", arguments: "{}" } },
        {
          id: "a",
          type: "function",
          function: { name: "x", arguments: '{"q":1}' },
        },
      ],
    };
    const group = layoutsOf([question, message]).get("m-1")!.segments[0]!;
    const calls = group.kind === "group" ? group.calls : [];
    expect(
      calls.map((call) => [call.toolCall.id, call.toolCall.function.arguments]),
    ).toEqual([
      ["a", '{"q":1}'],
      ["b", "{}"],
    ]);
  });

  it("finds results in all messages when the rendered list hides them", () => {
    const rendered = [question, callMessage("a")];
    const all = [...rendered, result("a")];
    const group = getToolCallLayouts(rendered, all, names).get("m-a")!
      .segments[0]!;
    expect(group.kind === "group" && group.calls[0]!.toolMessage?.id).toBe(
      "r-a",
    );
  });

  it("changes its signature when a result arrives for a call it holds", () => {
    const before = [question, callMessage("a"), callMessage("b")];
    const after = [...before, result("b")];
    const signature = (messages: Message[]) =>
      layoutsOf(messages).get("m-a")!.signature;
    expect(signature(after)).not.toBe(signature(before));
  });
});

describe("getTurnWork", () => {
  it("keeps thinking that trails the last call inside the work", () => {
    const messages = [
      question,
      think("r1", "Where do I look?"),
      callMessage("a"),
      result("a"),
      think("r2", "That settles the endpoint."),
      think("r3", "Three steps reads right."),
      say("t2", "The answer."),
    ];
    const turn = getTurnWork(messages, layoutsOf(messages)).get("u1")!;
    // Without the trailing reach, r2 and r3 would fall outside the work and
    // nothing would ever fold them away.
    expect([...turn.workMessageIds]).toEqual(["r1", "m-a", "r2", "r3"]);
    expect(turn.reasoningIds).toEqual(["r1", "r2", "r3"]);
  });

  it("stops the work at the text that answers", () => {
    const messages = [
      question,
      callMessage("a"),
      result("a"),
      say("t2", "The answer."),
      think("r9", "An afterthought."),
    ];
    const turn = getTurnWork(messages, layoutsOf(messages)).get("u1")!;
    expect([...turn.workMessageIds]).toEqual(["m-a"]);
    expect(turn.reasoningIds).toEqual([]);
  });

  it("leaves the thinking of a reply that called no tools out of the work", () => {
    // A reply with no calls has no work summary to unfold its thinking.
    const messages = [
      question,
      think("r1", "No lookup needed."),
      say("t2", "42."),
    ];
    const turn = getTurnWork(messages, layoutsOf(messages)).get("u1")!;
    expect([...turn.workMessageIds]).toEqual([]);
    expect(turn.reasoningIds).toEqual([]);
  });

  it("treats everything up to the last call as work, and the rest as the reply", () => {
    const messages = [
      question,
      say("t1", "Looking."),
      callMessage("a"),
      result("a"),
      say("t2", "The answer."),
    ];
    const turn = getTurnWork(messages, layoutsOf(messages)).get("u1")!;
    expect([...turn.workMessageIds]).toEqual(["t1", "m-a"]);
    expect(turn.firstMessageId).toBe("t1");
    expect(turn.calls.map((call) => call.toolCall.id)).toEqual(["a"]);
    expect(turn.replyTextMessageId).toBeUndefined();
    expect(turn.isLatest).toBe(true);
  });

  it("marks the answer that shares a message with the last call", () => {
    const answerWithCall: AssistantMessage = {
      ...callMessage("a"),
      id: "answer",
      content: "Here it is.",
    };
    const messages = [question, answerWithCall];
    const turn = getTurnWork(messages, layoutsOf(messages)).get("u1")!;
    expect(turn.replyTextMessageId).toBe("answer");
    expect([...turn.workMessageIds]).toEqual(["answer"]);
  });

  it("leaves out an earlier reply with no calls but keeps the latest one", () => {
    const messages = [say("hello", "Hi."), question, say("t", "Thinking.")];
    const turns = getTurnWork(messages, layoutsOf(messages));
    expect([...turns.keys()]).toEqual(["u1"]);
    expect([...turns.get("u1")!.workMessageIds]).toEqual([]);
  });

  it("keys a reply that no user message starts as start", () => {
    const messages = [callMessage("a")];
    expect([...getTurnWork(messages, layoutsOf(messages)).keys()]).toEqual([
      "start",
    ]);
  });

  const lookup: AssistantMessage = {
    ...callMessage("a"),
    content: "Let me look that up.",
  };

  it("keeps the answer written before a rendered card as the reply", () => {
    const messages = [
      question,
      lookup,
      result("a"),
      { ...callMessage("b"), content: "Mount Kilimanjaro is 5,895 m." },
      result("b"),
      callMessage("w", "weather"),
    ];
    const turn = getTurnWork(messages, layoutsOf(messages)).get("u1")!;
    expect(turn.replyTextMessageId).toBe("m-b");
    expect(turn.workMessageIds.has("m-a")).toBe(true);
    // The card stays in place, so the summary counts only what it folds.
    expect(turn.calls.map((call) => call.toolCall.id)).toEqual(["a", "b"]);
  });

  it("keeps thinking that follows a rendered card inside the work", () => {
    const messages = [
      question,
      callMessage("a"),
      result("a"),
      callMessage("w", "weather"),
      result("w"),
      think("r9", "That answers it."),
      say("t4", "Done."),
    ];
    const turn = getTurnWork(messages, layoutsOf(messages)).get("u1")!;
    expect(turn.workMessageIds.has("r9")).toBe(true);
    expect(turn.calls.map((call) => call.toolCall.id)).toEqual(["a"]);
  });

  it("leaves a rendered card with its own text out of the work", () => {
    const ask: AssistantMessage = {
      ...callMessage("w", "weather"),
      content: "Which city?",
    };
    const messages = [question, lookup, result("a"), ask];
    const turn = getTurnWork(messages, layoutsOf(messages)).get("u1")!;
    // The card's text is the reply, so the text before it was narration.
    expect([...turn.workMessageIds]).toEqual(["m-a"]);
    expect(turn.replyTextMessageId).toBeUndefined();
  });

  it("gives a reply whose only call is a rendered card no work", () => {
    const messages = [
      question,
      callMessage("w", "weather"),
      result("w"),
      { id: "u2", role: "user", content: "Paris." } satisfies Message,
      say("t", "Sunny."),
    ];
    expect(getTurnWork(messages, layoutsOf(messages)).has("u1")).toBe(false);
  });
});

describe("getToolCallRendererNames", () => {
  const renderers = [
    { name: "*", group: true },
    { name: "search", group: true },
    { name: "weather" },
  ];

  it("reads registered renderers and their group opt-in (React)", () => {
    expect(summarize(getToolCallRendererNames(renderers))).toEqual({
      named: ["search", "weather"],
      groupedNames: ["search"],
      wildcard: true,
      wildcardGroups: true,
    });
  });

  it("reports no wildcard when none is registered", () => {
    expect(summarize(getToolCallRendererNames([{ name: "search" }]))).toEqual({
      named: ["search"],
      groupedNames: [],
      wildcard: false,
      wildcardGroups: false,
    });
  });

  it("names a tool-call-<name> slot's tool and never groups it (Vue)", () => {
    const result = getToolCallRendererNames(renderers, {
      slotNames: ["tool-call-search", "tool-call-files", "header"],
    });
    expect(summarize(result)).toEqual({
      named: ["files", "search", "weather"],
      groupedNames: [],
      wildcard: true,
      wildcardGroups: true,
    });
  });

  it("treats a tool-call slot as a wildcard that turns grouping off (Vue)", () => {
    const result = getToolCallRendererNames([{ name: "search", group: true }], {
      slotNames: ["tool-call"],
    });
    expect(summarize(result)).toEqual({
      named: ["search"],
      groupedNames: [],
      wildcard: true,
      wildcardGroups: false,
    });
  });

  it("names extra tools without grouping them, and groups the built-in card (Angular)", () => {
    const result = getToolCallRendererNames([{ name: "search", group: true }], {
      extraNamed: ["client_tool", "approve"],
      builtInWildcard: { enabled: true, groups: true },
    });
    expect(summarize(result)).toEqual({
      named: ["approve", "client_tool", "search"],
      groupedNames: ["search"],
      wildcard: true,
      wildcardGroups: true,
    });
  });

  it("lets an app wildcard's group choice win over the built-in card (Angular)", () => {
    const result = getToolCallRendererNames([{ name: "*" }], {
      builtInWildcard: { enabled: true, groups: true },
    });
    expect(result.wildcard).toBe(true);
    expect(result.wildcardGroups).toBe(false);
  });

  it("adds no wildcard when the built-in card is off (Angular)", () => {
    const result = getToolCallRendererNames([], {
      builtInWildcard: { enabled: false, groups: true },
    });
    expect(result.wildcard).toBe(false);
    expect(result.wildcardGroups).toBe(false);
  });
});

describe("turn open state", () => {
  const state = (overrides: Partial<Parameters<typeof isTurnWorkOpen>[1]>) => ({
    toggledTurns: new Map<string, boolean>(),
    isRunning: true,
    latestTurnKey: "u2",
    ...overrides,
  });

  it("finds the latest turn key from the last user message", () => {
    expect(
      getLatestTurnKey([question, say("a", "x"), { ...question, id: "u2" }]),
    ).toBe("u2");
    expect(getLatestTurnKey([say("a", "x")])).toBe("start");
  });

  it("opens only the latest turn while running, unless the user toggled it", () => {
    expect(isTurnWorkOpen("u2", state({}))).toBe(true);
    expect(isTurnWorkOpen("u1", state({}))).toBe(false);
    expect(isTurnWorkOpen("u2", state({ isRunning: false }))).toBe(false);
    expect(
      isTurnWorkOpen("u2", state({ toggledTurns: new Map([["u2", false]]) })),
    ).toBe(false);
    expect(
      isTurnWorkOpen(
        "u1",
        state({ isRunning: false, toggledTurns: new Map([["u1", true]]) }),
      ),
    ).toBe(true);
  });

  it("keeps the answer text out of the open work", () => {
    const messages = [
      question,
      say("t1", "Looking."),
      { ...callMessage("a"), id: "answer", content: "Done." },
    ];
    const turns = getTurnWork(messages, layoutsOf(messages)).values();
    const { workOpen, workTextOpen } = getWorkOpenState(
      turns,
      state({ latestTurnKey: "u1" }),
    );
    expect([...workOpen]).toEqual([
      ["t1", true],
      ["answer", true],
    ]);
    expect([...workTextOpen]).toEqual([["t1", true]]);
  });

  it("shows only the latest thought while the agent works on the reply", () => {
    const messages = [
      question,
      think("r1", "Where do I look?"),
      callMessage("a"),
      result("a"),
      think("r2", "That settles the endpoint."),
      think("r3", "Three steps reads right."),
    ];
    const turns = () => getTurnWork(messages, layoutsOf(messages)).values();
    const working = getWorkOpenState(turns(), state({ latestTurnKey: "u1" }));
    expect([...working.reasoningOpen]).toEqual([
      ["r1", false],
      ["r2", false],
      ["r3", true],
    ]);

    // Once the reply is done, the thinking folds with the rest of the work,
    // and opening the work brings every thought back.
    const done = getWorkOpenState(
      turns(),
      state({ latestTurnKey: "u1", isRunning: false }),
    );
    expect([...done.reasoningOpen].every(([, open]) => !open)).toBe(true);
    const opened = getWorkOpenState(
      turns(),
      state({
        latestTurnKey: "u1",
        isRunning: false,
        toggledTurns: new Map([["u1", true]]),
      }),
    );
    expect([...opened.reasoningOpen].every(([, open]) => open)).toBe(true);
  });
});

describe("recordWorkTime", () => {
  const record = (
    workTimes: Map<string, WorkTime>,
    isRunning: boolean,
    now: number,
    lastMessageRole: Message["role"] = "assistant",
  ) =>
    recordWorkTime(workTimes, {
      isRunning,
      latestTurnKey: "u1",
      lastMessageRole,
      now,
    });

  it("sums run times and leaves out the wait between runs", () => {
    const workTimes = new Map<string, WorkTime>();
    record(workTimes, true, 1000, "user");
    record(workTimes, true, 2000);
    record(workTimes, false, 4000);
    record(workTimes, false, 9000);
    record(workTimes, true, 10000);
    record(workTimes, false, 11500);
    expect(workTimes.get("u1")).toEqual({
      elapsedMs: 4500,
      workingSince: undefined,
    });
  });

  it("does not time a reply this client did not see start", () => {
    const workTimes = new Map<string, WorkTime>();
    record(workTimes, true, 1000, "assistant");
    expect(workTimes.size).toBe(0);
  });
});

describe("tool-call group helpers", () => {
  it.each([
    [result("a"), true, "done"],
    [result("a", "boom"), false, "failed"],
    [undefined, true, "running"],
    [undefined, false, "stopped"],
  ] as const)(
    "gives a row with result %o and active %s the status %s",
    (toolMessage, active, status) => {
      expect(getToolCallRowStatus(entry("a", "x", toolMessage), active)).toBe(
        status,
      );
    },
  );

  it("previews the first non-empty string argument with whitespace collapsed", () => {
    expect(
      getArgumentPreview({ count: 2, empty: " ", cmd: "ls \n  -la" }),
    ).toBe("ls -la");
    expect(getArgumentPreview({ count: 2 })).toBeUndefined();
    expect(getArgumentPreview("ls")).toBeUndefined();
  });

  it("previews arguments that are still streaming as partial JSON", () => {
    const streaming: ToolCallEntry = {
      toolCall: callMessage("a", "run", '{"path": "src/app.ts", "line')
        .toolCalls![0]!,
    };
    expect(getToolCallPreview(streaming)).toBe("src/app.ts");
  });

  it("names the tools used, counting repeats", () => {
    const calls = [entry("1", "run"), entry("2", "read"), entry("3", "run")];
    expect(formatToolNames(calls)).toBe("run ×2, read");
  });

  it("counts the failed calls", () => {
    const calls = [
      entry("1", "run", result("1", "boom")),
      entry("2", "run", result("2")),
      entry("3", "run"),
    ];
    expect(countFailedToolCalls(calls)).toBe(1);
  });

  it("picks the word that fits the count", () => {
    const words = { one: "tool", other: "tools" };
    expect([0, 1, 3].map((count) => pluralize(count, words))).toEqual([
      "0 tools",
      "1 tool",
      "3 tools",
    ]);
  });

  it("stringifies payloads, with placeholders for values JSON cannot encode", () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const bare: { self?: unknown } = Object.create(null);
    bare.self = bare;

    expect(stringifyToolCallPayload("raw")).toBe("raw");
    expect(stringifyToolCallPayload({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(stringifyToolCallPayload(circular)).toBe(
      '{\n  "self": "[Circular]"\n}',
    );
    expect(stringifyToolCallPayload(bare)).toBe('{\n  "self": "[Circular]"\n}');
    expect(stringifyToolCallPayload({ n: 12n, f: () => 1, u: undefined })).toBe(
      '{\n  "n": "12n",\n  "f": "[Function]",\n  "u": "[Undefined]"\n}',
    );
  });

  it("reads an unencodable payload as a placeholder", () => {
    const throwing = {
      toJSON() {
        throw new Error("no");
      },
    };

    expect(stringifyToolCallPayload(throwing)).toBe("[Unserializable value]");
    expect(stringifyToolCallAttr(throwing)).toBe("");
  });

  it("stringifies attribute values on one line", () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;

    expect(stringifyToolCallAttr(undefined)).toBe("");
    expect(stringifyToolCallAttr(null)).toBe("");
    expect(stringifyToolCallAttr("3 cats")).toBe("3 cats");
    expect(stringifyToolCallAttr({ query: "cats" })).toBe('{"query":"cats"}');
    expect(stringifyToolCallAttr(circular)).toBe('{"self":"[Circular]"}');
  });
});

describe("durations", () => {
  it("formats work time as seconds, then minutes and seconds", () => {
    expect([-5, 1999, 45000, 65000, 120000].map(formatWorkDuration)).toEqual([
      "0s",
      "1s",
      "45s",
      "1m 5s",
      "2m",
    ]);
  });

  it("splits reasoning time into the unit a label renders", () => {
    expect([0.4, 12.6, 120, 65].map(formatReasoningDuration)).toEqual([
      { unit: "fewSeconds" },
      { unit: "seconds", seconds: 13 },
      { unit: "minutes", minutes: 2 },
      { unit: "minutesSeconds", minutes: 1, seconds: 5 },
    ]);
  });
});

describe("getToolCallGroupState", () => {
  it("names the first unfinished call while the group is active", () => {
    const calls = [
      entry("a", "read_file", result("a")),
      entry("b", "run_command"),
      entry("c", "run_command"),
    ];

    const state = getToolCallGroupState(calls, true, false);

    expect(state.current?.toolCall.id).toBe("b");
    expect(state.preview).toBe("cmd b");
    expect(state.status).toBe("running");
    expect(state.done).toBe(1);
    expect(state.statuses).toEqual(["done", "running", "running"]);
  });

  it("keeps the latest call as the subject between calls of an active group", () => {
    const calls = [entry("a", "x", result("a")), entry("b", "x", result("b"))];

    expect(getToolCallGroupState(calls, true, false).current?.toolCall.id).toBe(
      "b",
    );
  });

  it("is failed when a call failed, before stopped", () => {
    const calls = [entry("a", "x", result("a", "boom")), entry("b")];

    const state = getToolCallGroupState(calls, false, false);

    expect(state.current).toBeUndefined();
    expect(state.status).toBe("failed");
    expect([...state.failedIds]).toEqual(["a"]);
    expect(state.statusById.get("b")).toBe("stopped");
  });

  it("is stopped when a call never got a result, and done when all did", () => {
    expect(getToolCallGroupState([entry("a")], false, false).status).toBe(
      "stopped",
    );
    expect(
      getToolCallGroupState([entry("a", "x", result("a"))], false, false)
        .status,
    ).toBe("done");
  });

  it("shows at most two cards behind a closed stack, and none while open", () => {
    const calls = ["a", "b", "c", "d"].map((id) => entry(id));

    expect(getToolCallGroupState(calls, false, false).behind).toBe(2);
    expect(getToolCallGroupState(calls.slice(0, 2), false, false).behind).toBe(
      1,
    );
    expect(getToolCallGroupState(calls, false, true).behind).toBe(0);
    expect(getToolCallGroupState([], false, false).behind).toBe(0);
  });

  it("describes the latest call for the top of a stack", () => {
    const state = getToolCallGroupState(
      [entry("a", "x", result("a")), entry("b")],
      true,
      false,
    );

    expect(state.latest?.toolCall.id).toBe("b");
    expect(state.latestStatus).toBe("running");
    expect(state.latestPreview).toBe("cmd b");
  });
});

describe("toolCallAppearance", () => {
  it("maps each display to its group appearance", () => {
    expect(
      (["grouped", "line", "stacked", "turn", "separate"] as const).map(
        toolCallAppearance,
      ),
    ).toEqual(["card", "line", "stack", undefined, undefined]);
  });
});

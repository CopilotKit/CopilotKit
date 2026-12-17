// The producer half of the Standard UI wire contract. It runs the Standard
// UI middleware over scripted agents and checks the AG-UI events against
// the JSON fixtures that the client tests of @copilotkit/core and
// @copilotkit/react-core replay. Run with UPDATE_WIRE_FIXTURES=1 to write
// the fixtures again.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EventType } from "@ag-ui/client";
import type {
  ActivitySnapshotEvent,
  BaseEvent,
  Message,
  MessagesSnapshotEvent,
  RunAgentInput,
} from "@ag-ui/client";
import { firstValueFrom, toArray } from "rxjs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createOpenUI } from "@standard_ui/openui";
import type { StandardUIV1 } from "@standard_ui/ag-ui";
import { createGenerativeUI } from "@copilotkit/shared/generative-ui";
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

const FIXTURE_DIR = fileURLToPath(
  new URL(
    "../../../../core/src/generative-ui/standard-ui/__tests__/wire/",
    import.meta.url,
  ),
);
const isUpdating = process.env.UPDATE_WIRE_FIXTURES === "1";

const Noop = () => null;

/**
 * The client UI of the wire fixtures. The core test of the fixtures builds
 * the same UI, and checks that its catalog is the one in the fixtures.
 */
const ui = createGenerativeUI({
  id: "wire",
  components: {
    Card: { component: Noop, slots: { child: "single" } },
    Column: { component: Noop, slots: { children: "multiple" } },
    Text: { component: Noop, props: z.object({ text: z.string() }) },
    Button: {
      component: Noop,
      props: z.object({ label: z.string() }),
      events: { onClick: { parameters: z.object({}) } },
    },
    TextField: {
      component: Noop,
      props: z.object({ label: z.string(), value: z.string().default("") }),
      writable: ["value"],
    },
  },
});

/** The A2UI 1.0 messages of the sign-up form. */
const a2uiForm = [
  {
    version: "1.0",
    createSurface: {
      surfaceId: "form",
      catalogId: "wire",
      dataModel: { name: "" },
      components: [
        { id: "root", component: "Card", child: "col" },
        {
          id: "col",
          component: "Column",
          children: ["title", "field", "submit"],
        },
        { id: "title", component: "Text", text: "Sign up" },
        {
          id: "field",
          component: "TextField",
          label: "Name",
          value: { "@path": "/name" },
        },
        {
          id: "submit",
          component: "Button",
          label: "Submit",
          onClick: { event: { name: "submit" } },
        },
      ],
    },
  },
];

/** The same form in OpenUI Lang. */
const openuiForm = [
  "root = Card(col)",
  "col = Column([title, field, submit])",
  'title = Text("Sign up")',
  'field = TextField("Name", $name)',
  'submit = Button("Submit", @submit())',
  '$name = ""',
].join("\n");

const anyComponent = {
  anyOf: ["Card", "Column", "Text", "Button", "TextField"].map((name) => ({
    $ref: `#/$defs/${name}`,
  })),
};

/** An OpenUI library with the components of {@link ui}. */
const openui = createOpenUI({
  library: {
    root: "Card",
    components: {
      TextField: {
        signature: "TextField(label: string, value?: $binding<string>)",
      },
    },
    schema: {
      properties: {
        Card: { $ref: "#/$defs/Card" },
        Column: { $ref: "#/$defs/Column" },
        Text: { $ref: "#/$defs/Text" },
        Button: { $ref: "#/$defs/Button" },
        TextField: { $ref: "#/$defs/TextField" },
      },
      actions: { submit: { params: { type: "object", properties: {} } } },
      $defs: {
        Card: {
          type: "object",
          properties: { child: anyComponent },
          required: ["child"],
        },
        Column: {
          type: "object",
          properties: { children: { type: "array", items: anyComponent } },
          required: ["children"],
        },
        Text: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        Button: {
          type: "object",
          properties: {
            label: { type: "string" },
            onClick: { $ref: "#/$defs/ActionExpression" },
          },
          required: ["label"],
        },
        TextField: {
          type: "object",
          properties: {
            label: { type: "string" },
            value: { type: "string" },
          },
          required: ["label"],
        },
      },
    },
  },
});

/** The run input that the client sends: the envelope of {@link ui}. */
function clientInput(
  runId: string,
  transport: "tool" | "markdown" = "tool",
): RunAgentInput {
  return {
    threadId: "t1",
    runId,
    state: {},
    messages: [],
    tools: [],
    context: [],
    forwardedProps: uiProps({
      catalog: { catalogId: ui.id, components: ui.manifestComponents },
      extensions: { copilotkit_transport: transport },
    }),
  };
}

/** Runs the middleware once over an agent that emits `script`. */
async function runWire(
  format: StandardUIV1 | GenerativeUIAdapterFactory,
  input: RunAgentInput,
  script: BaseEvent[],
  threads: StandardUIThreads,
) {
  const agent = new ScriptedAgent([
    { type: EventType.RUN_STARTED, threadId: "t1", runId: input.runId },
    ...script,
    { type: EventType.RUN_FINISHED, threadId: "t1", runId: input.runId },
  ]);
  const middleware = new CopilotKitStandardUIMiddleware({
    format,
    agentId: "default",
    threads,
  });
  return firstValueFrom(middleware.run(input, agent).pipe(toArray()));
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The events as JSON, with each random UUID replaced by `uuid-<n>` in the
 * order it first shows, so two runs give the same fixture.
 */
function normalized(events: BaseEvent[]) {
  const names = new Map<string, string>();
  const text = JSON.stringify(events).replace(UUID, (id) => {
    const name = names.get(id) ?? `uuid-${names.size + 1}`;
    names.set(id, name);
    return name;
  });
  const parsed: BaseEvent[] = JSON.parse(text);
  return parsed;
}

/** One wire fixture: the client input of the run, and the events it got. */
interface WireFixture {
  input: RunAgentInput;
  events: BaseEvent[];
}

/** Writes the fixture with UPDATE_WIRE_FIXTURES=1, else checks it. */
function matchFixture(name: string, fixture: WireFixture) {
  const path = `${FIXTURE_DIR}${name}`;
  if (isUpdating) {
    mkdirSync(FIXTURE_DIR, { recursive: true });
    writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
    return;
  }
  expect(
    existsSync(path),
    `${name} is missing: run with UPDATE_WIRE_FIXTURES=1`,
  ).toBe(true);
  const stored: WireFixture = JSON.parse(readFileSync(path, "utf8"));
  expect(fixture).toEqual(stored);
}

function activitySnapshot(events: BaseEvent[]) {
  const snapshot = events.find(
    (e): e is ActivitySnapshotEvent => e.type === EventType.ACTIVITY_SNAPSHOT,
  );
  if (!snapshot) throw new Error("the run has no ACTIVITY_SNAPSHOT");
  return snapshot;
}

/** The fence that the guide of an OpenUI markdown run names. */
const OPENUI_FENCE = '```ui language="text/vnd.openui-lang;version=1.0"';

/**
 * An assistant message with two OpenUI fences between prose, streamed in
 * parts of 9 characters.
 */
function openuiMarkdownMessage(): BaseEvent[] {
  const fence = [OPENUI_FENCE, openuiForm, "```", ""].join("\n");
  const text = `Here is the form:\n${fence}And again:\n${fence}Done.`;
  return [
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "msg-1",
      role: "assistant",
    },
    ...chunk(text, 9).map((delta) => ({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "msg-1",
      delta,
    })),
    { type: EventType.TEXT_MESSAGE_END, messageId: "msg-1" },
  ];
}

/** The history of the thread after the first run, without its activity. */
const history: Message[] = [
  { id: "u1", role: "user", content: "Show a sign-up form" },
  {
    id: "a1",
    role: "assistant",
    toolCalls: [
      {
        id: "call-1",
        type: "function",
        function: {
          name: "render_ui",
          arguments: JSON.stringify({ messages: a2uiForm }),
        },
      },
    ],
  },
  { id: "tool-1", role: "tool", toolCallId: "call-1", content: "{}" },
  { id: "a2", role: "assistant", content: "Here is the form." },
];

// The A2UI fixtures hold A2UI 1.0 messages, so their runs use the JSON
// format, not the default A2UI Express.
describe("Standard UI wire fixtures", () => {
  it.each([
    {
      name: "a2ui-tool.json",
      format: a2uiFromCatalog({ inferenceFormat: "json" }),
      args: JSON.stringify({ messages: a2uiForm }),
    },
    {
      name: "openui-tool.json",
      format: openui,
      args: JSON.stringify({ ui: openuiForm }),
    },
  ])(
    "$name: a render_ui call shows one standard-ui surface",
    async (scenario) => {
      const input = clientInput("r1");
      const events = normalized(
        await runWire(
          scenario.format,
          input,
          renderCall(scenario.args),
          new StandardUIThreads(),
        ),
      );

      const snapshot = activitySnapshot(events);
      expect(snapshot.activityType).toBe("standard-ui");
      expect(snapshot.content).toMatchObject({
        surfaceId: "call-1",
        catalog: { id: "wire" },
      });
      matchFixture(scenario.name, { input, events });
    },
  );

  it("openui-markdown.json: each OpenUI fence of a message shows one standard-ui surface", async () => {
    const input = clientInput("r1", "markdown");
    const events = normalized(
      await runWire(
        openui,
        input,
        openuiMarkdownMessage(),
        new StandardUIThreads(),
      ),
    );

    const surfaceIds = events
      .filter(
        (e): e is ActivitySnapshotEvent =>
          e.type === EventType.ACTIVITY_SNAPSHOT,
      )
      .map((e) => e.messageId);
    expect(surfaceIds).toEqual(["standard-ui:msg-1", "standard-ui:msg-1-1"]);
    matchFixture("openui-markdown.json", { input, events });
  });

  it("reload.json: a later snapshot of the thread holds the surface of the first run", async () => {
    const threads = new StandardUIThreads();
    await runWire(
      a2uiFromCatalog({ inferenceFormat: "json" }),
      clientInput("r1"),
      renderCall(JSON.stringify({ messages: a2uiForm })),
      threads,
    );
    const input = clientInput("r2");

    const events = normalized(
      await runWire(
        a2uiFromCatalog({ inferenceFormat: "json" }),
        input,
        [{ type: EventType.MESSAGES_SNAPSHOT, messages: history }],
        threads,
      ),
    );

    const snapshot = events.find(
      (e): e is MessagesSnapshotEvent => e.type === EventType.MESSAGES_SNAPSHOT,
    );
    expect(snapshot?.messages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "standard-ui:call-1",
      "tool-1",
      "a2",
    ]);
    matchFixture("reload.json", { input, events });
  });
});

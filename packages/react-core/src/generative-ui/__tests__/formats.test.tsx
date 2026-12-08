import React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RunAgentInput } from "@ag-ui/client";
import type * as SharedModule from "@copilotkit/shared";
import { CopilotKitProvider } from "../../providers/CopilotKitProvider";
import { CopilotChatConfigurationProvider } from "../../providers/CopilotChatConfigurationProvider";
import { CopilotChat } from "../../components/chat/CopilotChat";
import { useCopilotKit } from "../../context";
import {
  MockStepwiseAgent,
  runFinishedEvent,
  runStartedEvent,
  textChunkEvent,
} from "../../__tests__/utils/test-helpers";
import { createGenerativeUI } from "../catalog";
import type { GenerativeUIComponentProps } from "../catalog";
import { useGenerativeUIFunction } from "../hooks";
import { jsonRender, openuiLang, standardUI } from "../index";
import type { GenerativeUIMarkdownConfig } from "../runtime-context";

/** The description of the context entry with the json-render guide. */
const JSON_RENDER_GUIDE_DESCRIPTION =
  "Generative UI markdown guide: how to write UI surfaces inside ```json-render code fences in a normal markdown reply.";

// The shared test setup gives every randomUUID call the same id. Core keeps
// context entries by id, so two entries would replace each other.
vi.mock("@copilotkit/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof SharedModule>()),
  randomUUID: () => crypto.randomUUID(),
}));

class CapturingAgent extends MockStepwiseAgent {
  static inputs: RunAgentInput[] = [];
  run(input: RunAgentInput) {
    CapturingAgent.inputs.push(input);
    return super.run(input);
  }
}

function Button({ label }: { label: string }) {
  return <button>{label}</button>;
}

function Column({ children }: { children?: React.ReactNode }) {
  return <div>{children}</div>;
}

// Not named "Text": a chat surface lifts a literal Text into chat prose,
// and this test pins what the renderer does with the component.
function Note({ text }: { text: string }) {
  return <p data-testid="note">{text}</p>;
}

function TextField({
  label,
  value,
  setValue,
}: GenerativeUIComponentProps<typeof ui, "TextField">) {
  return (
    <input
      aria-label={label}
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  );
}

function Toggle({
  label,
  checked,
  setChecked,
}: GenerativeUIComponentProps<typeof ui, "Toggle">) {
  return (
    <input
      type="checkbox"
      aria-label={label}
      checked={checked}
      onChange={(event) => setChecked(event.target.checked)}
    />
  );
}

const ui = createGenerativeUI({
  id: "shop",
  functions: {
    countryChanged: { parameters: z.object({ country: z.string() }) },
  },
  components: {
    Button: { component: Button, props: z.object({ label: z.string() }) },
    Column: { component: Column, slots: { children: "multiple" } },
    Note: { component: Note, props: z.object({ text: z.string() }) },
    TextField: {
      component: TextField,
      props: z.object({ label: z.string(), value: z.string().default("") }),
      writable: ["value"],
    },
    Toggle: {
      component: Toggle,
      props: z.object({
        label: z.string(),
        checked: z.boolean().default(false),
      }),
      writable: ["checked"],
    },
  },
});

const T = "thread-1";

/** A fence of `language` with one JSON item on each line. */
function fence(language: string, items: object[]) {
  const body = items.map((item) => JSON.stringify(item)).join("\n");
  return `\`\`\`${language}\n${body}\n\`\`\`\n`;
}

/** The A2UI 1.0 operations of a surface with a Column root. */
function columnSurface(
  surfaceId: string,
  data: Record<string, unknown>,
  children: object[],
) {
  return [
    { version: "1.0", createSurface: { surfaceId, catalogId: "shop" } },
    {
      version: "1.0",
      updateDataModel: { surfaceId, path: "/", value: data },
    },
    {
      version: "1.0",
      updateComponents: {
        surfaceId,
        components: [
          {
            id: "root",
            component: "Column",
            children: children.map((child) => ("id" in child ? child.id : "")),
          },
          ...children,
        ],
      },
    },
  ];
}

type CopilotKit = ReturnType<typeof useCopilotKit>["copilotkit"];

function setup(
  config: Partial<GenerativeUIMarkdownConfig> = {},
  extra?: React.ReactNode,
) {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent();
  const captured: { copilotkit?: CopilotKit } = {};
  function Probe() {
    captured.copilotkit = useCopilotKit().copilotkit;
    return null;
  }
  render(
    <CopilotKitProvider
      agents__unsafe_dev_only={{ default: agent }}
      generativeUI={{ ui, transport: "markdown", ...config }}
    >
      <CopilotChatConfigurationProvider agentId="default" threadId={T}>
        <Probe />
        {extra}
        <div style={{ height: 400 }}>
          <CopilotChat welcomeScreen={false} />
        </div>
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>,
  );
  return { agent, copilotkit: captured.copilotkit! };
}

async function send(text: string) {
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
}

/** Sends `prompt`, then streams `content` as one assistant message. */
async function reply(agent: CapturingAgent, prompt: string, content: string) {
  await send(prompt);
  agent.emit(runStartedEvent({ threadId: T, runId: "r1" }));
  agent.emit(textChunkEvent("m1", content));
  agent.emit(runFinishedEvent({ threadId: T, runId: "r1" }));
}

/** Runs `agent` once to the end. Returns the input of that run. */
async function runOnce(copilotkit: CopilotKit, agent: CapturingAgent) {
  const index = CapturingAgent.inputs.length;
  const pending = copilotkit.runAgent({ agent });
  await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(index + 1));
  agent.emit(runStartedEvent());
  agent.emit(runFinishedEvent());
  await pending;
  return CapturingAgent.inputs[index]!;
}

const chatSurfaces = () =>
  document.querySelectorAll<HTMLElement>("[data-generative-ui-chat-surface]");

describe("markdown transport with a json-render format", () => {
  it("renders a json-render fence with the catalog components", async () => {
    const { agent } = setup({ format: jsonRender() });

    await reply(
      agent,
      "show",
      `Here you go:\n${fence("json-render", [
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
      ])}`,
    );

    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
    expect(chatSurfaces()[0]!.dataset.generativeUiChatSurface).toBe("m1-0");
    expect(within(chatSurfaces()[0]!).getByRole("button").textContent).toBe(
      "Buy",
    );
    expect(screen.queryByText(/elements\/buy/)).toBeNull();
  });

  it("sends the json-render guide as the only context entry", async () => {
    const { copilotkit, agent } = setup({ format: jsonRender() });

    const input = await runOnce(copilotkit, agent);

    expect(input.context.map((entry) => entry.description)).toEqual([
      JSON_RENDER_GUIDE_DESCRIPTION,
    ]);
    expect(input.context[0]!.value).toContain("```json-render");
  });
});

describe("the visible extension", () => {
  it("hides a component while its visible path is false", async () => {
    const { agent } = setup();

    await reply(
      agent,
      "show",
      fence(
        "a2ui",
        columnSurface("s1", { show: false }, [
          {
            id: "toggle",
            component: "Toggle",
            label: "More",
            checked: { "@path": "/show" },
          },
          {
            id: "details",
            component: "Note",
            text: "Details",
            metadata: {
              extensions: { copilotkit: { visible: { "@path": "/show" } } },
            },
          },
        ]),
      ),
    );

    const toggle = await screen.findByRole("checkbox", { name: "More" });
    expect(screen.queryByText("Details")).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(screen.getByTestId("note").textContent).toBe("Details"),
    );

    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByText("Details")).toBeNull());
  });
});

describe("the watch extension", () => {
  it("runs the mounted function when the watched path changes, not on the first value", async () => {
    const handler = vi.fn();
    function CountryChanged() {
      useGenerativeUIFunction(ui, "countryChanged", handler);
      return null;
    }
    const { agent } = setup({}, <CountryChanged />);

    await reply(
      agent,
      "show",
      fence(
        "a2ui",
        columnSurface("s1", { country: "DE" }, [
          {
            id: "country",
            component: "TextField",
            label: "Country",
            value: { "@path": "/country" },
            metadata: {
              extensions: {
                copilotkit: {
                  watch: {
                    "/country": {
                      functionCall: {
                        "@call": "countryChanged",
                        args: { country: { "@path": "/country" } },
                      },
                    },
                  },
                },
              },
            },
          },
        ]),
      ),
    );

    const input = await screen.findByRole("textbox", { name: "Country" });
    expect(handler).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "FR" } });

    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]![0]).toEqual({ country: "FR" });
  });
});

describe("markdown transport with the OpenUI Lang format", () => {
  // The example program of the Formats docs page, with the standard catalog.
  const program = [
    "root = Card([title, email, buttons])",
    '$email = ""',
    'title = Title("Join the beta")',
    'email = TextField("Email", $email)',
    'buttons = Row([Button("Clear", @Reset($email)), Button("Join", @ToAssistant("Join the beta", {email: $email}))])',
  ].join("\n");

  it("renders the docs example, and @Reset clears the bound input", async () => {
    const { agent } = setup({ ui: standardUI, format: openuiLang() });

    await reply(
      agent,
      "show",
      `Sign up here:\n\`\`\`openui\n${program}\n\`\`\``,
    );

    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
    const surface = chatSurfaces()[0]!;
    expect(within(surface).getByText("Join the beta")).toBeTruthy();
    const email = within(surface).getByRole("textbox", { name: "Email" });
    fireEvent.change(email, { target: { value: "ada@example.com" } });
    await waitFor(() =>
      expect((email as HTMLInputElement).value).toBe("ada@example.com"),
    );

    fireEvent.click(within(surface).getByRole("button", { name: "Clear" }));

    await waitFor(() => expect((email as HTMLInputElement).value).toBe(""));
    expect(screen.queryByText(/@Reset/)).toBeNull();
  });
});

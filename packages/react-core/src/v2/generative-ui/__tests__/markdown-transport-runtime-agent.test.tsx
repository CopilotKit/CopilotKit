/**
 * #8129: the markdown transport with an agent that the runtime serves
 * (`runtimeUrl`, REST transport), not a local dev agent. The agent is the
 * proxied runtime agent that core makes from `/info`, and it reads a
 * `text/event-stream` response from a stubbed `fetch`.
 */
import React, { useEffect } from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type * as SharedModule from "@copilotkit/shared";
import { CopilotKitProvider } from "../../providers/CopilotKitProvider";
import { CopilotChat } from "../../components/chat/CopilotChat";
import { useCopilotKit } from "../../context";
import { useAgent } from "../../hooks/use-agent";
import { createGenerativeUI } from "../catalog";

// The shared test setup gives every randomUUID call the same id.
vi.mock("@copilotkit/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof SharedModule>()),
  randomUUID: () => crypto.randomUUID(),
}));

function Button({ label }: { label: string }) {
  return <button>{label}</button>;
}

const ui = createGenerativeUI({
  id: "shop",
  components: {
    Button: { component: Button, props: z.object({ label: z.string() }) },
  },
});

const RUNTIME_URL = "http://localhost:59996/api/copilotkit";
const encoder = new TextEncoder();

function fence() {
  const operations = [
    { version: "1.0", createSurface: { surfaceId: "s1", catalogId: "shop" } },
    {
      version: "1.0",
      updateComponents: {
        surfaceId: "s1",
        components: [{ id: "root", component: "Button", label: "Buy" }],
      },
    },
  ];
  const body = operations.map((op) => JSON.stringify(op)).join("\n");
  return `Here is the offer:\n\`\`\`a2ui\n${body}\n\`\`\`\n`;
}

function sse(events: object[]): Response {
  const payload = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function runResponse(threadId: string, runId: string, text?: string) {
  const messageId = `assistant-${runId}`;
  return sse([
    { type: "RUN_STARTED", threadId, runId },
    ...(text === undefined
      ? []
      : [
          { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
          { type: "TEXT_MESSAGE_CONTENT", messageId, delta: text },
          { type: "TEXT_MESSAGE_END", messageId },
        ]),
    { type: "RUN_FINISHED", threadId, runId, result: { newMessages: [] } },
  ]);
}

const runStarts: string[] = [];

/** Records the run starts of core, and starts a run without core. */
function RunProbe() {
  const { copilotkit } = useCopilotKit();
  const { agent } = useAgent();
  useEffect(() => {
    const subscription = copilotkit.subscribe({
      onAgentRunStarted: (event) => {
        runStarts.push(event.agent.agentId ?? "");
      },
    });
    return () => subscription.unsubscribe();
  }, [copilotkit]);
  if (copilotkit.getAgent("default") !== agent) return null;
  return (
    <div data-testid="runtime-ready">
      <button data-testid="direct-run" onClick={() => void agent.runAgent()} />
    </div>
  );
}

const chatSurfaces = () =>
  document.querySelectorAll<HTMLElement>("[data-generative-ui-chat-surface]");

describe("markdown transport with a runtime agent (#8129)", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    runStarts.length = 0;
    HTMLElement.prototype.scrollTo = vi.fn();
    global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/info")) {
        return new Response(
          JSON.stringify({
            version: "1.0.0",
            agents: { default: { name: "default", description: "" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/threads?")) {
        return new Response(JSON.stringify({ threads: [], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const input = JSON.parse(String(init?.body ?? "{}")) as {
        threadId?: string;
        runId?: string;
      };
      const threadId = input.threadId ?? "thread";
      const runId = input.runId ?? "run";
      if (u.endsWith("/agent/default/connect")) {
        return runResponse(threadId, runId);
      }
      if (u.endsWith("/agent/default/run")) {
        return runResponse(threadId, runId, fence());
      }
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  /** Renders a chat with the runtime agent, and waits for `/info`. */
  async function renderChat() {
    render(
      <CopilotKitProvider
        runtimeUrl={RUNTIME_URL}
        useSingleEndpoint={false}
        generativeUI={{ ui, transport: "markdown" }}
      >
        <RunProbe />
        <div style={{ height: 400 }}>
          <CopilotChat welcomeScreen={false} />
        </div>
      </CopilotKitProvider>,
    );
    await screen.findByTestId("runtime-ready");
  }

  async function expectSurface() {
    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
    expect(chatSurfaces()[0].dataset.generativeUiChatSurface).toBe("s1");
    expect(within(chatSurfaces()[0]).getByRole("button").textContent).toBe(
      "Buy",
    );
    expect(document.body.textContent).not.toContain("createSurface");
  }

  it("renders the fence of a run that the chat starts", async () => {
    await renderChat();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "show" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await expectSurface();
    expect(runStarts).toEqual(["default"]);
  });

  it("renders the fence of a run that the app starts with agent.runAgent()", async () => {
    await renderChat();
    fireEvent.click(screen.getByTestId("direct-run"));

    // The text of the message shows that the run reached the chat.
    await screen.findByText("Here is the offer:");
    await expectSurface();
    // Core did not start this run.
    expect(runStarts).toEqual([]);
  });
});

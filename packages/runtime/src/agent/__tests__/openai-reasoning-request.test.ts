import { afterEach, describe, expect, it, vi } from "vitest";
import { BuiltInAgent } from "../index";
import { collectEvents } from "./test-helpers";

// Runs the real `ai` and `@ai-sdk/openai` packages and records the HTTP request
// body, so it checks what the installed OpenAI provider actually sends (#8356).
// A mocked provider cannot catch a provider version that drops the setting.
function captureOpenAIRequests(): Record<string, any>[] {
  const bodies: Record<string, any>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({ error: { message: "stop", type: "invalid_request" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }),
  );
  return bodies;
}

async function firstRequest(
  api: "responses" | "chat",
  config: ConstructorParameters<typeof BuiltInAgent>[0],
): Promise<Record<string, any>> {
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("COPILOTKIT_OPENAI_API", api);
  const bodies = captureOpenAIRequests();
  await collectEvents(
    new BuiltInAgent(config)["run"]({
      threadId: "thread",
      runId: "run",
      messages: [{ id: "user", role: "user", content: "Hello" }],
      tools: [],
      context: [],
      state: {},
    }),
  ).catch(() => undefined);
  expect(bodies.length).toBeGreaterThan(0);
  return bodies[0];
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OpenAI reasoning effort in the request", () => {
  it.each(["gpt-6-luna", "gpt-6-sol", "gpt-6.1-terra", "gpt-5.2"])(
    "sends reasoning effort for %s on the Responses API",
    async (model) => {
      const body = await firstRequest("responses", {
        model: `openai/${model}`,
        providerOptions: { openai: { reasoningEffort: "low" } },
      });
      expect(body.model).toBe(model);
      expect(body.reasoning).toEqual({ effort: "low" });
    },
  );

  it("sends reasoning effort none for gpt-6-luna on the Responses API", async () => {
    const body = await firstRequest("responses", {
      model: "openai/gpt-6-luna",
      providerOptions: { openai: { reasoningEffort: "none" } },
    });
    expect(body.reasoning).toEqual({ effort: "none" });
  });

  it("keeps the forced reasoning_effort none for gpt-6-luna on Chat Completions", async () => {
    const body = await firstRequest("chat", {
      model: "openai/gpt-6-luna",
      providerOptions: { openai: { reasoningEffort: "medium" } },
    });
    expect(body.reasoning_effort).toBe("none");
  });

  it("does not send reasoning effort for a non-reasoning model", async () => {
    const body = await firstRequest("responses", {
      model: "openai/gpt-4.1",
      providerOptions: { openai: { reasoningEffort: "low" } },
    });
    expect(body.reasoning).toBeUndefined();
  });

  // As a reasoning model, gpt-6 no longer takes sampling settings, and the
  // provider sends the system prompt as a developer message.
  it.each([
    ["responses", "gpt-6-luna"],
    ["chat", "gpt-6-luna"],
  ] as const)(
    "drops temperature and topP and sends the prompt as developer for %s %s",
    async (api, model) => {
      const body = await firstRequest(api, {
        model: `openai/${model}`,
        temperature: 0.2,
        topP: 0.5,
        prompt: "SYS",
      });
      expect(body.temperature).toBeUndefined();
      expect(body.top_p).toBeUndefined();
      const messages = api === "chat" ? body.messages : body.input;
      expect(messages[0].role).toBe("developer");
    },
  );

  it("keeps temperature, topP and the system role for a non-reasoning model", async () => {
    const body = await firstRequest("responses", {
      model: "openai/gpt-4.1",
      temperature: 0.2,
      topP: 0.5,
      prompt: "SYS",
    });
    expect(body.temperature).toBe(0.2);
    expect(body.top_p).toBe(0.5);
    expect(body.input[0].role).toBe("system");
  });
});

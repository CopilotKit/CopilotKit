import { afterEach, describe, expect, it, vi } from "vitest";
import { BuiltInAgent } from "../index";
import type { BuiltInAgentClassicConfig } from "../index";
import { collectEvents } from "./test-helpers";

// Runs the real `ai` and `@ai-sdk/openai` packages and records the HTTP request
// body, so it checks what the installed OpenAI provider actually sends (#8356).
// A mocked provider cannot catch a provider version that drops the setting.
type CapturedRequest = { url: string; body: Record<string, any> };

function captureOpenAIRequests(): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({ error: { message: "stop", type: "invalid_request" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }),
  );
  return requests;
}

const ENDPOINTS = {
  responses: "https://api.openai.com/v1/responses",
  chat: "https://api.openai.com/v1/chat/completions",
};

// Runs the agent once and returns the first request body. It also checks that
// the request went to the expected endpoint with the expected model, so a test
// cannot pass on a request for a different API or model.
async function firstRequest(
  api: "responses" | "chat",
  config: BuiltInAgentClassicConfig,
): Promise<Record<string, any>> {
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("COPILOTKIT_OPENAI_API", api);
  vi.stubEnv("OPENAI_BASE_URL", undefined);
  const requests = captureOpenAIRequests();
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
  expect(requests.length).toBeGreaterThan(0);
  const { url, body } = requests[0];
  expect(url).toBe(ENDPOINTS[api]);
  expect(`openai/${body.model}`).toBe(config.model);
  return body;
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

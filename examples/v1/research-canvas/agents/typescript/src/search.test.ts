import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import type { RunnableConfig } from "@langchain/core/runnables";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentState } from "./state";

const dependencies = vi.hoisted(() => ({
  search: vi.fn<(query: string) => Promise<unknown>>(),
  tavily: vi.fn(),
  getModel: vi.fn(),
  invoke:
    vi.fn<
      (messages: BaseMessage[], config: RunnableConfig) => Promise<AIMessage>
    >(),
}));

vi.mock("@tavily/core", () => ({ tavily: dependencies.tavily }));

vi.mock("./model", () => ({ getModel: dependencies.getModel }));

vi.mock("@copilotkit/sdk-js/langgraph", () => ({
  copilotkitCustomizeConfig: (config: RunnableConfig) => config,
  copilotkitEmitState: async () => {},
}));

// The patterns SearchRow uses in src/components/ToolRows.tsx to read a Search
// result. Kept here so a wording change on either side fails a test.
const SEARCH_FAILED = /^Search failed: ([\s\S]*?)\.(?: Do not retry|$)/;
const SOME_SEARCHES_FAILED = /\. Some searches failed: ([\s\S]+?)\.?$/;

/** A fresh copy of search.ts, so its lazily created client starts unset. */
async function loadSearch() {
  vi.resetModules();
  return import("./search.js");
}

function searchState(queries: string[]): AgentState {
  return {
    copilotkit: {
      actions: [],
      context: [],
      interceptedToolCalls: [],
      originalAIMessageId: "",
    },
    logs: [],
    messages: [
      new HumanMessage("How long do penguins live?"),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "call-1", name: "Search", args: { queries } }],
      }),
    ],
    model: "openai",
    report: "",
    research_question: "",
    resources: [],
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  dependencies.tavily.mockReturnValue({ search: dependencies.search });
  dependencies.getModel.mockReturnValue({
    bindTools: () => ({ invoke: dependencies.invoke }),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

test("the module loads without a Tavily key and search names the missing key", async () => {
  vi.stubEnv("TAVILY_API_KEY", "");
  const { searchTavily } = await loadSearch();

  await expect(searchTavily("penguin lifespan")).rejects.toThrow(
    "TAVILY_API_KEY is not set on the agent server",
  );
  expect(dependencies.tavily).not.toHaveBeenCalled();
});

test("when every search fails, the result says so and no resources are picked", async () => {
  vi.stubEnv("TAVILY_API_KEY", "");
  const { search_node } = await loadSearch();

  const update = await search_node(
    searchState(["penguin lifespan", "emperor penguin age"]),
    {},
  );

  expect(update.messages).toHaveLength(1);
  const [message] = update.messages;
  expect(message).toBeInstanceOf(ToolMessage);
  expect(message.content).toBe(
    "Search failed: TAVILY_API_KEY is not set on the agent server. " +
      "Do not retry the search, and do not write or update the report. " +
      "Tell the user that web search failed and why.",
  );
  expect(String(message.content).match(SEARCH_FAILED)?.[1]).toBe(
    "TAVILY_API_KEY is not set on the agent server",
  );
  expect(update.logs).toEqual([]);
  expect(dependencies.getModel).not.toHaveBeenCalled();
});

test("a partial failure names the failed query and drops invented URLs", async () => {
  vi.stubEnv("TAVILY_API_KEY", "test-tavily-key");
  dependencies.search.mockImplementation(async (query) => {
    if (query === "broken query") throw new Error("Rate limited.");
    return {
      query,
      results: [{ url: "https://example.org/penguins", title: "Penguins" }],
    };
  });
  dependencies.invoke.mockResolvedValue(
    new AIMessage({
      content: "",
      tool_calls: [
        {
          id: "call-extract",
          name: "ExtractResources",
          args: {
            resources: [
              {
                url: "https://example.org/penguins",
                title: "Penguins",
                description: "Real",
              },
              {
                url: "https://made-up.example/a",
                title: "Invented",
                description: "Fake",
              },
            ],
          },
        },
      ],
    }),
  );
  const { search_node } = await loadSearch();

  const update = await search_node(
    searchState(["penguin lifespan", "broken query"]),
    {},
  );

  expect(
    update.resources?.map((resource: { url: string }) => resource.url),
  ).toEqual(["https://example.org/penguins"]);
  const searchResult = String(update.messages[0].content);
  expect(searchResult.match(SOME_SEARCHES_FAILED)?.[1]).toBe(
    '"broken query" (Tavily: Rate limited)',
  );
  const prompt = dependencies.invoke.mock.calls[0][0][0].content;
  expect(prompt).toContain("Only use URLs that appear in the search results");
});

test("results without any URL skip the forced resource pick", async () => {
  vi.stubEnv("TAVILY_API_KEY", "test-tavily-key");
  dependencies.search.mockResolvedValue({ query: "x", results: [] });
  const { search_node } = await loadSearch();

  const update = await search_node(searchState(["penguin lifespan"]), {});

  expect(update.messages[0].content).toBe("Added the following resources: [].");
  expect(dependencies.getModel).not.toHaveBeenCalled();
});

test("a failed search keeps Search and WriteReport away until the user writes again", async () => {
  const { searchFailedThisTurn } = await import("./chat.js");
  const failed = new ToolMessage({
    tool_call_id: "call-1",
    content: "Search failed: no key. Do not retry the search",
  });

  expect(searchFailedThisTurn([new HumanMessage("Research"), failed])).toBe(
    true,
  );
  expect(
    searchFailedThisTurn([failed, new HumanMessage("I added the key, retry")]),
  ).toBe(false);
});

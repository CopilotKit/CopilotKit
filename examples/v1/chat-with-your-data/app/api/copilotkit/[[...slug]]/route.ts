import { tavily } from "@tavily/core";
import {
  BuiltInAgent,
  CopilotRuntime,
  createCopilotRuntimeHandler,
  defineTool,
  InMemoryAgentRunner,
} from "@copilotkit/runtime/v2";
import { z } from "zod";
import { prompt } from "../../../../lib/prompt";
import { SEARCH_NO_RETRY } from "../../../../lib/search-tool";

const searchInternet = defineTool({
  name: "searchInternet",
  description: "Searches the internet for information.",
  parameters: z.object({
    query: z.string().describe("The query to search the internet for."),
  }),
  execute: async ({ query }) => {
    // Read the key per call so a key added to the host applies without a
    // rebuild. The thrown message reaches the chat as the tool's error result,
    // and the model reads it too: a missing key won't appear mid-conversation,
    // so tell it not to retry.
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      throw new Error(
        `Web search isn't set up on this server: TAVILY_API_KEY is missing. ${SEARCH_NO_RETRY}`,
      );
    }
    const client = tavily({ apiKey });
    return client.search(query, { maxResults: 5 });
  },
});

const agent = new BuiltInAgent({
  model: process.env.COPILOTKIT_MODEL ?? "openai/gpt-6-luna",
  prompt,
  tools: [searchInternet],
  maxSteps: 5,
});

const runtime = new CopilotRuntime({
  agents: { default: agent },
  runner: new InMemoryAgentRunner(),
});

const handler = createCopilotRuntimeHandler({
  runtime,
  basePath: "/api/copilotkit",
});

export const GET = handler;
export const POST = handler;

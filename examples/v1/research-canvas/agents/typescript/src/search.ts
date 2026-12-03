/**
 * Search Node
 */

/**
 * The search node is responsible for searching the internet for information.
 */

import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { tavily } from "@tavily/core";
import type { AgentState, Resource } from "./state";
import type { RunnableConfig } from "@langchain/core/runnables";
import type { AIMessage } from "@langchain/core/messages";
import { SystemMessage, ToolMessage } from "@langchain/core/messages";
import { getModel } from "./model";
import { createSearchProgress } from "./search-progress";
import {
  copilotkitCustomizeConfig,
  copilotkitEmitState,
} from "@copilotkit/sdk-js/langgraph";

const ResourceInput = z.object({
  url: z.string().describe("The URL of the resource"),
  title: z.string().describe("The title of the resource"),
  description: z.string().describe("A short description of the resource"),
});

const ExtractResources = tool(() => {}, {
  name: "ExtractResources",
  description: "Extract the 3-5 most relevant resources from a search result.",
  schema: z.object({ resources: z.array(ResourceInput) }),
});

type TavilyClient = ReturnType<typeof tavily>;
type SearchResponse = Awaited<ReturnType<TavilyClient["search"]>>;
type SearchFailure = { query: string; reason: string };

let tavilyClient: TavilyClient | undefined;

/**
 * Create the Tavily client on first use. tavily() throws when it has no key,
 * so creating it at import time stopped the whole agent from starting; this
 * way only search fails, and search_node reports why.
 */
function getTavilyClient(): TavilyClient {
  if (!tavilyClient) {
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      throw new Error("TAVILY_API_KEY is not set on the agent server");
    }
    tavilyClient = tavily({ apiKey });
  }
  return tavilyClient;
}

/** Searches one query. */
export async function searchTavily(query: string): Promise<SearchResponse> {
  const client = getTavilyClient();
  try {
    return await client.search(query, {});
  } catch (error) {
    // The chat shows this after "Search failed", so name the service rather
    // than repeat that the search failed. The agent targets es2016, whose
    // Error constructor takes no options, so the cause is set afterwards.
    throw Object.assign(new Error(`Tavily: ${reasonOf(error)}`), {
      cause: error,
    });
  }
}

function reasonOf(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\.+$/, "") || "Unknown error";
}

/*
 * The Search tool results below are parsed by SearchRow in
 * src/components/ToolRows.tsx (SEARCH_FAILED and SOME_SEARCHES_FAILED), and
 * agents/python/src/lib/search.py writes the same sentences. Change all three
 * together.
 */

/** The Search result when every query failed. */
export function searchFailedMessage(failures: SearchFailure[]) {
  const reasons = [...new Set(failures.map((failure) => failure.reason))]
    .sort()
    .join("; ");
  return (
    `Search failed: ${reasons}. Do not retry the search, and do not write or ` +
    "update the report. Tell the user that web search failed and why."
  );
}

/** Appended to a Search result when only some queries failed. */
export function someSearchesFailedNote(failures: SearchFailure[]) {
  if (failures.length === 0) return "";
  const list = failures
    .map(({ query, reason }) => `"${query}" (${reason})`)
    .join("; ");
  return ` Some searches failed: ${list}.`;
}

/** Every result URL the successful searches returned. */
export function foundUrls(responses: SearchResponse[]) {
  return new Set(
    responses.flatMap((response) =>
      (response.results ?? [])
        .map((result) => result.url)
        .filter((url): url is string => typeof url === "string" && url !== ""),
    ),
  );
}

/**
 * Keep only the resources whose URL a search returned. ExtractResources is a
 * forced tool call, so when the results hold little the model can make up
 * URLs to fill the 3-5 it was asked for; the canvas presents every resource as
 * a real source.
 */
export function keepFoundResources<T extends { url: string }>(
  resources: T[],
  urls: Set<string>,
): T[] {
  return resources.filter((resource) => {
    if (urls.has(resource.url)) return true;
    console.warn(
      `Dropped a resource that no search returned: ${JSON.stringify(resource.url)}`,
    );
    return false;
  });
}

export async function search_node(state: AgentState, config: RunnableConfig) {
  const aiMessage = state["messages"][
    state["messages"].length - 1
  ] as AIMessage;
  const toolCallId = aiMessage.tool_calls![0]["id"]!;

  let resources = state["resources"] || [];
  let logs = state["logs"] || [];

  const queries: string[] = aiMessage.tool_calls![0]["args"]["queries"];

  const searchProgress = createSearchProgress(logs, queries);
  const { messages, ...restOfState } = state;
  await copilotkitEmitState(config, {
    ...restOfState,
    logs,
    resources,
  });

  const search_results: SearchResponse[] = [];
  const failures: SearchFailure[] = [];

  for (let i = 0; i < queries.length; i++) {
    const query = queries[i];
    try {
      search_results.push(await searchTavily(query));
    } catch (error) {
      const reason = reasonOf(error);
      console.warn(`Search for ${JSON.stringify(query)} failed: ${reason}`);
      failures.push({ query, reason });
    }
    searchProgress.complete(i);
    await copilotkitEmitState(config, {
      ...restOfState,
      logs,
      resources,
    });
  }

  logs = [];
  await copilotkitEmitState(config, {
    ...restOfState,
    resources,
    logs,
  });

  if (failures.length > 0 && search_results.length === 0) {
    // Every query failed (for example, TAVILY_API_KEY is missing or invalid).
    // There is nothing to cite, so skip ExtractResources, which would
    // otherwise be forced to name sources, and tell the chat model to report
    // the failure. The chat prompt (chat.ts) backs this up: no new search and
    // no report after a failed search.
    return {
      messages: [
        new ToolMessage({
          tool_call_id: toolCallId,
          content: searchFailedMessage(failures),
          name: "Search",
        }),
      ],
      logs,
    };
  }

  const failureNote = someSearchesFailedNote(failures);
  const urls = foundUrls(search_results);

  if (urls.size === 0) {
    // Nothing to pick from, and a forced ExtractResources call would invent.
    return {
      messages: [
        new ToolMessage({
          tool_call_id: toolCallId,
          content: `Added the following resources: [].${failureNote}`,
          name: "Search",
        }),
      ],
      logs,
    };
  }

  const searchResultsToolMessageFull = new ToolMessage({
    tool_call_id: toolCallId,
    content: `Performed search: ${JSON.stringify(search_results)}`,
    name: "Search",
  });

  const searchResultsToolMessage = new ToolMessage({
    tool_call_id: toolCallId,
    content: `Performed search.${failureNote}`,
    name: "Search",
  });

  const customConfig = copilotkitCustomizeConfig(config, {
    emitIntermediateState: [
      {
        stateKey: "resources",
        tool: "ExtractResources",
        toolArgument: "resources",
      },
    ],
  });

  const model = getModel(state);
  const invokeArgs: Record<string, any> = {};
  if (model.constructor.name === "ChatOpenAI") {
    invokeArgs["parallel_tool_calls"] = false;
  }

  const response = await model.bindTools!([ExtractResources], {
    ...invokeArgs,
    tool_choice: "ExtractResources",
  }).invoke(
    [
      new SystemMessage({
        content: `You need to extract the 3-5 most relevant resources from the following search results.
Only use URLs that appear in the search results, copied exactly. Never make up a URL.
If fewer than 3 results are relevant, extract fewer.`,
      }),
      ...state["messages"],
      searchResultsToolMessageFull,
    ],
    customConfig,
  );

  const aiMessageResponse = response as AIMessage;
  const extracted: Resource[] =
    aiMessageResponse.tool_calls![0]["args"]["resources"];
  const newResources = keepFoundResources(extracted, urls);

  resources.push(...newResources);

  return {
    messages: [
      searchResultsToolMessage,
      aiMessageResponse,
      new ToolMessage({
        tool_call_id: aiMessageResponse.tool_calls![0]["id"]!,
        content: `Resources added.`,
        name: "ExtractResources",
      }),
    ],
    resources,
    logs,
  };
}

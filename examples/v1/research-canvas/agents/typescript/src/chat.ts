/**
 * Chat Node
 */

import type { RunnableConfig } from "@langchain/core/runnables";
import type { AgentState, Resource } from "./state";
import { getModel } from "./model";
import { downloadResource } from "./download";
import type { AIMessage, BaseMessage } from "@langchain/core/messages";
import {
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { copilotkitCustomizeConfig } from "@copilotkit/sdk-js/langgraph";

const Search = tool(() => {}, {
  name: "Search",
  description:
    "A list of one or more search queries to find good resources to support the research.",
  schema: z.object({ queries: z.array(z.string()) }),
});

const WriteReport = tool(() => {}, {
  name: "WriteReport",
  description: "Write the research report.",
  schema: z.object({ report: z.string() }),
});

const WriteResearchQuestion = tool(() => {}, {
  name: "WriteResearchQuestion",
  description: "Write the research question.",
  schema: z.object({ research_question: z.string() }),
});

const DeleteResources = tool(() => {}, {
  name: "DeleteResources",
  description: "Delete the URLs from the resources.",
  schema: z.object({ urls: z.array(z.string()) }),
});

const REPORT_WRITTEN = "Report written.";

// Said when the model ends its turn with no words. The chat should never end on
// a bare tool row: the person needs to hear what happened and where to look.
export const CLOSING_AFTER_REPORT =
  "The draft is ready in the Research Draft panel. " +
  "Tell me what you would like to change.";
export const CLOSING_AFTER_FAILED_SEARCH =
  "Web search failed, so I have no sources and did not write a report. " +
  "The reason is shown on the search step above.";

/** Whether a tool result since the user's last message starts with prefix. */
function toolResultThisTurn(messages: readonly BaseMessage[], prefix: string) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (HumanMessage.isInstance(message)) return false;
    if (
      ToolMessage.isInstance(message) &&
      typeof message.content === "string" &&
      message.content.startsWith(prefix)
    ) {
      return true;
    }
  }
  return false;
}

/** Whether a Search result since the user's last message says search failed. */
export function searchFailedThisTurn(messages: readonly BaseMessage[]) {
  return toolResultThisTurn(messages, "Search failed:");
}

/** Whether WriteReport has run since the user's last message. */
export function reportWrittenThisTurn(messages: readonly BaseMessage[]) {
  return toolResultThisTurn(messages, REPORT_WRITTEN);
}

export async function chat_node(state: AgentState, config: RunnableConfig) {
  const customConfig = copilotkitCustomizeConfig(config, {
    emitIntermediateState: [
      {
        stateKey: "report",
        tool: "WriteReport",
        toolArgument: "report",
      },
      {
        stateKey: "research_question",
        tool: "WriteResearchQuestion",
        toolArgument: "research_question",
      },
    ],
    emitToolCalls: "DeleteResources",
  });

  state["resources"] = state.resources || [];
  const researchQuestion = state.research_question || "";
  const report = state.report || "";

  const resources: Resource[] = [];

  for (const resource of state["resources"]) {
    const content = await downloadResource(resource.url);
    resources.push({ ...resource, content });
  }

  const model = getModel(state);
  const invokeArgs: Record<string, unknown> = {};
  if (model.constructor.name === "ChatOpenAI") {
    invokeArgs["parallel_tool_calls"] = false;
  }

  // Once a search has failed outright in this turn (see search_node in
  // search.ts), leave Search and WriteReport out of reach until the user writes
  // again. The prompt already says not to use them; this makes sure the model
  // can neither loop on a search that cannot work nor write a report with no
  // sources. After the report is written, the same holds: the turn ends with a
  // short reply, not another search or rewrite.
  const searchFailed = searchFailedThisTurn(state.messages);
  const reportWritten = reportWrittenThisTurn(state.messages);
  const tools =
    searchFailed || reportWritten
      ? [WriteResearchQuestion, DeleteResources]
      : [Search, WriteReport, WriteResearchQuestion, DeleteResources];

  const response = await model.bindTools!(tools, invokeArgs).invoke(
    [
      new SystemMessage(
        `You are a research assistant. You help the user with writing a research report.
        Do not recite the resources, instead use them to answer the user's question.
        If the research question below is empty and the user asks about something to research,
        first call WriteResearchQuestion with a one-line question that captures what they want to know.
        You should use the search tool to get resources before answering the user's question.
        If a Search result since the user's last message starts with "Search failed", do not search
        again and do not write or update the report: tell the user that web search failed and give
        the reason from that result. Search again only when the user asks. If the user then asks you
        to write the report anyway, write it from what you know, and say in the report and in your
        reply that it cites no sources.
        To write the report, you should use the WriteReport tool. Never EVER respond with the report, only use the tool.
        After you write the report, end your turn with at most two short sentences: give the short answer,
        say the full draft is in the Research Draft panel, and offer one next step.
        If a research question is provided, YOU MUST NOT ASK FOR IT AGAIN.

        This is the research question:
        ${researchQuestion}

        This is the research report:
        ${report}

        Here are the resources that you have available:
        ${JSON.stringify(resources)}
        `,
      ),
      ...state.messages,
    ],
    customConfig,
  );

  const aiMessage = response as AIMessage;

  if (aiMessage.tool_calls && aiMessage.tool_calls.length > 0) {
    if (aiMessage.tool_calls[0].name === "WriteReport") {
      const report = aiMessage.tool_calls[0].args.report;
      return {
        report,
        messages: [
          aiMessage,
          new ToolMessage({
            tool_call_id: aiMessage.tool_calls![0]["id"]!,
            content: REPORT_WRITTEN,
            name: "WriteReport",
          }),
        ],
      };
    } else if (aiMessage.tool_calls[0].name === "WriteResearchQuestion") {
      const researchQuestion = aiMessage.tool_calls[0].args.research_question;
      return {
        research_question: researchQuestion,
        messages: [
          aiMessage,
          new ToolMessage({
            tool_call_id: aiMessage.tool_calls![0]["id"]!,
            content: "Research question written.",
            name: "WriteResearchQuestion",
          }),
        ],
      };
    }
  }

  const toolCalls = aiMessage.tool_calls ?? [];
  if (toolCalls.length === 0 && !aiMessage.text.trim()) {
    // The model ended the turn without words. Keep the message (same id, so
    // the client replaces it in place) and say what happened.
    const closing = reportWritten
      ? CLOSING_AFTER_REPORT
      : searchFailed
        ? CLOSING_AFTER_FAILED_SEARCH
        : undefined;
    if (closing) aiMessage.content = closing;
  }

  return {
    messages: response,
  };
}

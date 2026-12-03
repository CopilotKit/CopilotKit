"""Chat Node"""

from typing import List, Literal, Sequence, cast

from copilotkit.langgraph import copilotkit_customize_config
from langchain.tools import tool
from langchain_core.messages import (
    AIMessage,
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_core.runnables import RunnableConfig
from langgraph.types import Command

from src.lib.download import get_resource
from src.lib.model import get_model
from src.lib.state import AgentState


@tool
def Search(queries: List[str]):  # pylint: disable=invalid-name,unused-argument
    """A list of one or more search queries to find good resources to support the research."""


@tool
def WriteReport(report: str):  # pylint: disable=invalid-name,unused-argument
    """Write the research report."""


@tool
def WriteResearchQuestion(research_question: str):  # pylint: disable=invalid-name,unused-argument
    """Write the research question."""


@tool
def DeleteResources(urls: List[str]):  # pylint: disable=invalid-name,unused-argument
    """Delete the URLs from the resources."""


REPORT_WRITTEN = "Report written."

# Said when the model ends its turn with no words. The chat should never end on
# a bare tool row: the person needs to hear what happened and where to look.
CLOSING_AFTER_REPORT = (
    "The draft is ready in the Research Draft panel. "
    "Tell me what you would like to change."
)
CLOSING_AFTER_FAILED_SEARCH = (
    "Web search failed, so I have no sources and did not write a report. "
    "The reason is shown on the search step above."
)


def _tool_result_this_turn(messages: Sequence[BaseMessage], prefix: str) -> bool:
    """Whether a tool result since the user's last message starts with prefix."""
    for message in reversed(messages):
        if isinstance(message, HumanMessage):
            return False
        if isinstance(message, ToolMessage) and str(message.content).startswith(prefix):
            return True
    return False


def search_failed_this_turn(messages: Sequence[BaseMessage]) -> bool:
    """Whether a Search result since the user's last message says search failed."""
    return _tool_result_this_turn(messages, "Search failed:")


def report_written_this_turn(messages: Sequence[BaseMessage]) -> bool:
    """Whether WriteReport has run since the user's last message."""
    return _tool_result_this_turn(messages, REPORT_WRITTEN)


async def chat_node(
    state: AgentState, config: RunnableConfig
) -> Command[Literal["search_node", "chat_node", "delete_node", "__end__"]]:
    """
    Chat Node
    """

    config = copilotkit_customize_config(
        config,
        emit_intermediate_state=[
            {
                "state_key": "report",
                "tool": "WriteReport",
                "tool_argument": "report",
            },
            {
                "state_key": "research_question",
                "tool": "WriteResearchQuestion",
                "tool_argument": "research_question",
            },
        ],
    )

    state["resources"] = state.get("resources", [])
    research_question = state.get("research_question", "")
    report = state.get("report", "")

    resources = []

    for resource in state["resources"]:
        content = get_resource(resource["url"])
        if content == "ERROR":
            continue
        resources.append({**resource, "content": content})

    model = get_model(state)
    # Prepare the kwargs for the ainvoke method
    ainvoke_kwargs = {}
    if model.__class__.__name__ in ["ChatOpenAI"]:
        ainvoke_kwargs["parallel_tool_calls"] = False

    # Once a search has failed outright in this turn (see search_node in
    # src/lib/search.py), leave Search and WriteReport out of reach until the
    # user writes again. The prompt already says not to use them; this makes
    # sure the model can neither loop on a search that cannot work nor write a
    # report with no sources. After the report is written, the same holds: the
    # turn ends with a short reply, not another search or rewrite.
    search_failed = search_failed_this_turn(state["messages"])
    report_written = report_written_this_turn(state["messages"])
    tools = (
        [WriteResearchQuestion, DeleteResources]
        if search_failed or report_written
        else [Search, WriteReport, WriteResearchQuestion, DeleteResources]
    )

    response = await model.bind_tools(
        tools,
        **ainvoke_kwargs,  # Pass the kwargs conditionally
    ).ainvoke(
        [
            SystemMessage(
                content=f"""
            You are a research assistant. You help the user with writing a research report.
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
            {research_question}

            This is the research report:
            {report}

            Here are the resources that you have available:
            {resources}
            """
            ),
            *state["messages"],
        ],
        config,
    )

    ai_message = cast(AIMessage, response)

    if ai_message.tool_calls:
        if ai_message.tool_calls[0]["name"] == "WriteReport":
            report = ai_message.tool_calls[0]["args"].get("report", "")
            return Command(
                goto="chat_node",
                update={
                    "report": report,
                    "messages": [
                        ai_message,
                        ToolMessage(
                            tool_call_id=ai_message.tool_calls[0]["id"],
                            content=REPORT_WRITTEN,
                        ),
                    ],
                },
            )
        if ai_message.tool_calls[0]["name"] == "WriteResearchQuestion":
            return Command(
                goto="chat_node",
                update={
                    "research_question": ai_message.tool_calls[0]["args"][
                        "research_question"
                    ],
                    "messages": [
                        ai_message,
                        ToolMessage(
                            tool_call_id=ai_message.tool_calls[0]["id"],
                            content="Research question written.",
                        ),
                    ],
                },
            )

    if not ai_message.tool_calls and not ai_message.text.strip():
        # The model ended the turn without words. Keep the message (same id,
        # so the client replaces it in place) and say what happened.
        if report_written:
            ai_message.content = CLOSING_AFTER_REPORT
        elif search_failed:
            ai_message.content = CLOSING_AFTER_FAILED_SEARCH

    goto = "__end__"
    if ai_message.tool_calls and ai_message.tool_calls[0]["name"] == "Search":
        goto = "search_node"
    elif (
        ai_message.tool_calls and ai_message.tool_calls[0]["name"] == "DeleteResources"
    ):
        goto = "delete_node"

    return Command(goto=goto, update={"messages": response})

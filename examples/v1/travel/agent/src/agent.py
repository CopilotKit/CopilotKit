"""
This is the main entry point for the AI.
It defines the workflow graph and the entry point for the agent.
"""

# pylint: disable=line-too-long, unused-import
from typing import cast

from langchain_core.messages import AIMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, START, StateGraph

from src.chat import chat_node
from src.search import search_node
from src.state import AgentState
from src.trips import perform_trips_node

# Changes to trips are reviewed in the browser. The run ends on the tool call,
# the person answers on a card, and CopilotKit starts the next run with their
# answer as that call's tool result.
REVIEW_TOOLS = ("add_trips", "update_trips", "delete_trips")


def route_start(state: AgentState):
    """Apply a reviewed trip change first, otherwise go straight to chat.

    The answer to a review card arrives as a new run whose history ends with
    the tool result. CopilotKit starts every run from START rather than
    resuming a paused graph, so a pause after the tool call (interrupt_after)
    never reached perform_trips_node: the answer went to the chat node, which
    said the trip was added while the trips stayed as they were.
    """
    messages = state.get("messages", [])
    if (
        len(messages) >= 2
        and isinstance(messages[-1], ToolMessage)
        and isinstance(messages[-2], AIMessage)
        and messages[-2].tool_calls
        and messages[-2].tool_calls[0]["name"] in REVIEW_TOOLS
        and messages[-2].tool_calls[0]["id"] == messages[-1].tool_call_id
    ):
        return "perform_trips_node"
    return "chat_node"


# Route is responsible for determing the next node based on the last message. This
# is needed because LangGraph does not automatically route to nodes, instead that
# is handled through code.
def route(state: AgentState):
    """Route after the chat node."""
    messages = state.get("messages", [])
    if messages and isinstance(messages[-1], AIMessage):
        ai_message = cast(AIMessage, messages[-1])

        # If the last AI message has tool calls we need to determine whether to
        # hand a review to the browser or to search.
        if ai_message.tool_calls:
            tool_name = ai_message.tool_calls[0]["name"]
            if tool_name in REVIEW_TOOLS:
                # End the run so the browser can show the review card.
                return END
            if tool_name in ["search_for_places"]:
                return "search_node"
            return "chat_node"

    if messages and isinstance(messages[-1], ToolMessage):
        return "chat_node"

    return END


graph_builder = StateGraph(AgentState)

graph_builder.add_node("chat_node", chat_node)
graph_builder.add_node("search_node", search_node)
graph_builder.add_node("perform_trips_node", perform_trips_node)

graph_builder.add_conditional_edges(
    START, route_start, ["perform_trips_node", "chat_node"]
)
graph_builder.add_conditional_edges(
    "chat_node", route, ["search_node", "chat_node", END]
)

graph_builder.add_edge("search_node", "chat_node")
graph_builder.add_edge("perform_trips_node", "chat_node")

graph = graph_builder.compile(checkpointer=MemorySaver())

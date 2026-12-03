import json
from typing import cast

from langchain_core.messages import AIMessage, SystemMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI

from src.search import search_for_places
from src.state import AgentState
from src.trips import add_trips, delete_trips, update_trips


@tool
def select_trip(trip_id: str):
    """Select a trip"""
    return f"Selected trip {trip_id}"


llm = ChatOpenAI(reasoning_effort="none", model="gpt-6-luna")
tools = [search_for_places, select_trip]


async def chat_node(state: AgentState, config: RunnableConfig):
    """Handle chat operations"""
    llm_with_tools = llm.bind_tools(
        [
            *tools,
            add_trips,
            update_trips,
            delete_trips,
            select_trip,
        ],
        parallel_tool_calls=False,
    )

    trips = state.get("trips", [])
    # Someone can delete every trip, so there may be no latest trip to describe.
    latest_trip = trips[-1] if trips else None

    system_message = f"""
    You are an agent that plans trips and helps the user with planning and managing their trips.
    If the user did not specify a location, you should ask them for a location.

    Plan the trips for the user, take their preferences into account if specified, but if they did not
    specify any preferences, call the search_for_places tool to find places of interest, restaurants, and activities.

    Unless the users prompt specifies otherwise, only use the first 10 results from the search_for_places tool relevant
    to the trip.

    A place's rating and address must come from a search_for_places result. Never make them up. If the search failed
    or did not return a place you add, set that place's rating to 0 and its address to an empty string; the app then
    shows neither. Keep every place description about the place itself and never mention the search there. In your
    reply, say once, in plain words, that those places were not looked up, so they have no address or rating. Do not
    mention the 0 or the empty address.

    When you add or edit a trip, you don't need to summarize what you added. Just give a high level summary of the trip
    and why you planned it that way.

    When you create or update a trip, you should set it as the selected trip.
    If you delete a trip, try to select another trip.

    When the AI say that it has successfully added the trip. Just provide a high level summary of the trip you had just added now ({json.dumps(latest_trip)}) and why you planned it that way and do not call any other tools.

    If an operation is cancelled by the user, DO NOT try to perform the operation again. Just ask what the user would like to do now
    instead.

    Current trips: {json.dumps(trips)}
    """

    # calling ainvoke instead of invoke is essential to get streaming to work properly on tool calls.
    response = await llm_with_tools.ainvoke(
        [SystemMessage(content=system_message), *state["messages"]],
        config=config,
    )

    ai_message = cast(AIMessage, response)

    if ai_message.tool_calls:
        if ai_message.tool_calls[0]["name"] == "select_trip":
            return {
                "selected_trip_id": ai_message.tool_calls[0]["args"].get("trip_id", ""),
                "messages": [
                    ai_message,
                    ToolMessage(
                        tool_call_id=ai_message.tool_calls[0]["id"],
                        content="Trip selected.",
                    ),
                ],
            }

    return {
        "messages": [response],
        "selected_trip_id": state.get("selected_trip_id", None),
        "trips": state.get("trips", []),
    }

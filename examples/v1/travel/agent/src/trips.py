import json
import uuid
from typing import List, cast

from langchain_core.callbacks import adispatch_custom_event
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool

from src.state import AgentState, Place, Trip


async def confirm(state: AgentState, config: RunnableConfig, message: AIMessage):
    """
    Store a confirmation and stream it to the browser under the same id.

    The chat node streams its reply right after this. The browser keeps the
    messages it streamed in place and adds any message it only sees in the
    run's final snapshot at the end, so a confirmation that was only stored
    would show below that reply. copilotkit_emit_message does not help: it picks
    its own id, and copilotkit 0.1.96 drops the text events it builds, sending
    only a custom event. ag-ui-langgraph's own manual event streams the text and
    keeps the id it is given.
    """
    message.id = message.id or str(uuid.uuid4())
    state["messages"].append(message)
    await adispatch_custom_event(
        "manually_emit_message",
        {"message_id": message.id, "message": message.content, "role": "assistant"},
        config=config,
    )


async def perform_trips_node(state: AgentState, config: RunnableConfig):
    """Execute trip operations"""
    ai_message = cast(AIMessage, state["messages"][-2])
    tool_message = cast(ToolMessage, state["messages"][-1])

    if tool_message.content == "CANCEL":
        await confirm(state, config, AIMessage(content="Cancelled the trip operation."))
        return state

    if tool_message.content != "SEND":
        args = ai_message.tool_calls[0].get("args", {})
        trips = args.get("trips", [])
        response = json.loads(tool_message.content)
        if isinstance(response, dict):
            if response["operation"] not in {"replace", "select"}:
                raise ValueError(
                    f"Unsupported place operation: {response['operation']}"
                )
            if "selections" in response:
                trips_by_id = {trip["id"]: trip for trip in trips}
                selected_place_ids_by_trip = {
                    selection["tripId"]: (
                        selection["placeIds"]
                        if "placeIds" in selection
                        else [
                            place["id"]
                            for place in trips_by_id[selection["tripId"]]["places"]
                        ]
                    )
                    for selection in response["selections"]
                }
                trips_to_filter = trips
            else:
                selected_place_ids_by_trip = {trips[0]["id"]: response["placeIds"]}
                trips_to_filter = trips[:1]
        else:
            selected_place_ids_by_trip = {
                trips[0]["id"]: response.split("|||")[0].split(",")
            }
            trips_to_filter = trips[:1]

        for trip in trips_to_filter:
            selected_place_ids = selected_place_ids_by_trip[trip["id"]]
            filtered_places: list[Place] = []
            seen_place_ids = set()
            available_places = list(trip["places"])
            if ai_message.tool_calls[0]["name"] == "update_trips":
                # A user may keep a current place that the proposal removed.
                current_trip = next(
                    (
                        current
                        for current in state["trips"]
                        if current["id"] == trip["id"]
                    ),
                    None,
                )
                if current_trip:
                    available_places.extend(current_trip["places"])
            for place in available_places:
                place_id = place["id"]
                if place_id in selected_place_ids and place_id not in seen_place_ids:
                    filtered_places.append(place)
                    seen_place_ids.add(place_id)
            trip["places"] = filtered_places

    if not isinstance(ai_message, AIMessage) or not ai_message.tool_calls:
        return state

    action_handlers = {
        "add_trips": lambda args: handle_add_trips(state, args),
        "delete_trips": lambda args: handle_delete_trips(state, args),
        "update_trips": lambda args: handle_update_trips(state, args),
    }

    # Initialize the trips list if it doesn't exist
    if not state.get("trips"):
        state["trips"] = []

    for tool_call in ai_message.tool_calls:
        action = tool_call["name"]
        args = tool_call.get("args", {})

        if action in action_handlers:
            await confirm(state, config, action_handlers[action](args))

    return state


@tool
def add_trips(trips: List[Trip]):
    """Add one or many trips to the list"""


def handle_add_trips(state: AgentState, args: dict) -> AIMessage:
    trips = args.get("trips", [])

    if not trips:
        return AIMessage(content="No trips were added.")

    state["trips"].extend(trips)
    state["selected_trip_id"] = trips[0]["id"]
    return AIMessage(content=f"Successfully added the trip(s)!")


@tool
def delete_trips(trip_ids: List[str]):
    """Delete one or many trips. YOU MUST NOT CALL this tool multiple times in a row!"""


def handle_delete_trips(state: AgentState, args: dict) -> AIMessage:
    trip_ids = args.get("trip_ids", [])

    # Clear selected_trip if it's being deleted
    if state.get("selected_trip_id") and state["selected_trip_id"] in trip_ids:
        state["selected_trip_id"] = None

    state["trips"] = [trip for trip in state["trips"] if trip["id"] not in trip_ids]
    return AIMessage(content=f"Successfully deleted the trip(s)!")


@tool
def update_trips(trips: List[Trip]):
    """Update one or many trips"""


def handle_update_trips(state: AgentState, args: dict) -> AIMessage:
    trips = args.get("trips", [])
    for trip in trips:
        state["trips"] = [
            {**existing_trip, **trip}
            if existing_trip["id"] == trip["id"]
            else existing_trip
            for existing_trip in state["trips"]
        ]
    return AIMessage(content=f"Successfully updated the trip(s)!")

"""
The search node is responsible for searching the internet for information.
"""

import json
import logging
import os
from typing import cast

import httpx
from copilotkit.langgraph import copilotkit_customize_config, copilotkit_emit_state
from langchain.tools import tool
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.runnables import RunnableConfig

from src.state import AgentState

logger = logging.getLogger(__name__)


@tool
def search_for_places(queries: list[str]) -> list[dict]:
    """Search for places based on a query, returns a list of places including their name, address, and coordinates."""


PLACES_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText"
PLACES_FIELD_MASK = (
    "places.id,places.displayName,places.formattedAddress,places.location,places.rating"
)
# The frontend matches these to show the outcome in the chat (lib/search-result.ts).
SEARCH_FAILED_PREFIX = "Place search failed"
SOME_SEARCHES_FAILED_PREFIX = "Some searches failed"
SEARCH_RESULTS_PREFIX = "Added the following search results: "
# Google's error messages are a sentence or two. This only guards the chat
# against an unexpectedly large body.
MAX_GOOGLE_MESSAGE_LENGTH = 300


class PlaceSearchError(Exception):
    """A place search that could not run; the message is safe to show the user.

    A configuration error (no key, or a key Google rejects) fails every search
    the same way, so there is no point trying again. Anything else, such as a
    dropped connection, may work on the next query or the next turn.
    """

    def __init__(self, message: str, *, configuration: bool = False):
        super().__init__(message)
        self.configuration = configuration


def _status_error(response: httpx.Response, api_key: str) -> PlaceSearchError:
    """Describe a 4xx or 5xx from the Places API, with Google's own reason.

    Google puts the reason in the JSON body ({"error": {"status", "message"}}),
    and without it a 403 could mean a blocked key, a disabled API or billing.
    Only those two fields are used. The request URL and headers are left out,
    since the key travels in a header.
    """
    google_status = ""
    google_message = ""
    reasons = set()
    try:
        body = response.json()
    except ValueError:
        body = None
    error = body.get("error") if isinstance(body, dict) else None
    if isinstance(error, dict):
        if isinstance(error.get("status"), str):
            google_status = error["status"]
        if isinstance(error.get("message"), str):
            # One line, so the frontend can read the reason back out.
            google_message = " ".join(error["message"].split())
        for detail in error.get("details") or []:
            if isinstance(detail, dict) and isinstance(detail.get("reason"), str):
                reasons.add(detail["reason"])
    # Google does not echo the key back, but this text reaches the model and
    # the chat, so make certain.
    google_message = google_message.replace(api_key, "[redacted]")
    google_message = google_message[:MAX_GOOGLE_MESSAGE_LENGTH].rstrip(". ")

    message = f"the Places API answered {response.status_code}"
    google_reason = ": ".join(part for part in (google_status, google_message) if part)
    if google_reason:
        message += f" ({google_reason})"
    # Google answers an invalid key with 400 API_KEY_INVALID, and a key that is
    # blocked, restricted or has no billing with 401 or 403.
    configuration = response.status_code in (401, 403) or "API_KEY_INVALID" in reasons
    return PlaceSearchError(message, configuration=configuration)


async def _search_places(
    client: httpx.AsyncClient, query: str, query_index: int
) -> list[dict]:
    """Search Places API (New) and map its response to the shared Place shape."""
    api_key = os.environ.get("GOOGLE_MAPS_API_KEY")
    if not api_key:
        raise PlaceSearchError(
            "GOOGLE_MAPS_API_KEY is not set on the agent server", configuration=True
        )

    try:
        response = await client.post(
            PLACES_SEARCH_URL,
            json={"textQuery": query},
            headers={
                "X-Goog-Api-Key": api_key,
                "X-Goog-FieldMask": PLACES_FIELD_MASK,
            },
            timeout=10.0,
        )
        response.raise_for_status()
        body = response.json()
    except httpx.HTTPStatusError as error:
        raise _status_error(error.response, api_key) from error
    except httpx.HTTPError as error:
        # Only the error's type: its text can include the request URL.
        raise PlaceSearchError(
            f"the Places API could not be reached ({type(error).__name__})"
        ) from error
    except ValueError as error:
        raise PlaceSearchError(
            "the Places API sent a response that is not JSON"
        ) from error
    if not isinstance(body, dict):
        raise PlaceSearchError("the Places API sent a response without places")

    places = []
    for result in body.get("places") or []:
        display_name = (result.get("displayName") or {}).get("text", "")
        location = result.get("location") or {}
        places.append(
            {
                "id": result.get("id", f"{display_name}-{query_index}"),
                "name": display_name,
                "address": result.get("formattedAddress", ""),
                "latitude": location.get("latitude", 0),
                "longitude": location.get("longitude", 0),
                "rating": result.get("rating", 0),
            }
        )

    return places


def _describe_failures(failures: list[tuple[str, PlaceSearchError]]) -> str:
    """Why the searches failed, on one line, naming each query unless they share a cause."""
    reasons = {str(error) for _, error in failures}
    if len(reasons) == 1 and (len(failures) > 1 or failures[0][1].configuration):
        # The same cause for every query, or one that has nothing to do with
        # the query (a missing key), reads better without the query list.
        return reasons.pop()
    return "; ".join(f"{query!r}: {error}" for query, error in failures)


def _search_result(
    places: list[dict], failures: list[tuple[str, PlaceSearchError]]
) -> str:
    """The tool result the model reads and the frontend parses."""
    results = f"{SEARCH_RESULTS_PREFIX}{json.dumps(places)}"
    if not failures:
        return results

    stop = any(error.configuration for _, error in failures)
    if not places:
        return (
            f"{SEARCH_FAILED_PREFIX}: {_describe_failures(failures)}. No places were"
            " found. Tell the user the place search failed and why"
            + (", and do not call search_for_places again." if stop else ".")
        )
    # Keep what was found. Each part sits on its own line, and the place list
    # comes last, so the frontend can read the failed queries and the list
    # apart. json.dumps never writes a newline.
    lines = [f"{SOME_SEARCHES_FAILED_PREFIX}: {_describe_failures(failures)}"]
    if stop:
        lines.append("Do not call search_for_places again.")
    lines.append(results)
    return "\n".join(lines)


async def search_node(state: AgentState, config: RunnableConfig):
    """
    The search node is responsible for searching the for places.
    """
    ai_message = cast(AIMessage, state["messages"][-1])

    config = copilotkit_customize_config(
        config,
        emit_intermediate_state=[
            {
                "state_key": "search_progress",
                "tool": "search_for_places",
                "tool_argument": "search_progress",
            }
        ],
    )

    state["search_progress"] = []
    queries = ai_message.tool_calls[0]["args"]["queries"]

    for query in queries:
        state["search_progress"].append({"query": query, "results": [], "done": False})

    await copilotkit_emit_state(config, state)

    places = []
    failures: list[tuple[str, PlaceSearchError]] = []
    stop = False
    async with httpx.AsyncClient() as client:
        for i, query in enumerate(queries):
            try:
                places.extend(await _search_places(client, query, i))
            except PlaceSearchError as error:
                logger.warning(
                    "Place search for %r failed: %s",
                    query,
                    error,
                    exc_info=error.__cause__,
                )
                failures.append((query, error))
                state["search_progress"][i]["failed"] = True
                stop = error.configuration
            state["search_progress"][i]["done"] = True
            await copilotkit_emit_state(config, state)
            if stop:
                # The remaining queries would fail the same way.
                break

    state["search_progress"] = []
    await copilotkit_emit_state(config, state)

    # A failed search still answers the tool call, so the run finishes and the
    # model can tell the user what went wrong instead of the chat going silent.
    state["messages"].append(
        ToolMessage(
            tool_call_id=ai_message.tool_calls[0]["id"],
            content=_search_result(places, failures),
        )
    )

    return state

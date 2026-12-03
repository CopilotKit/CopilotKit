"""
The search node is responsible for searching the internet for information.
"""

import asyncio
import logging
import os
from typing import Any, Dict, Iterable, List, cast

from copilotkit.langgraph import copilotkit_customize_config, copilotkit_emit_state
from langchain.tools import tool
from langchain_core.messages import AIMessage, SystemMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from pydantic import BaseModel, Field
from tavily import TavilyClient

from src.lib.model import get_model
from src.lib.state import AgentState

logger = logging.getLogger(__name__)


class ResourceInput(BaseModel):
    """A resource with a short description"""

    url: str = Field(description="The URL of the resource")
    title: str = Field(description="The title of the resource")
    description: str = Field(description="A short description of the resource")


@tool
def ExtractResources(resources: List[ResourceInput]):  # pylint: disable=invalid-name,unused-argument
    """Extract the 3-5 most relevant resources from a search result."""


_tavily_client: TavilyClient | None = None


def get_tavily_client() -> TavilyClient:
    """
    Create the Tavily client on first use. Creating it at import time would stop
    the whole agent from starting when TAVILY_API_KEY is missing; this way only
    search fails, and search_node reports why.
    """
    global _tavily_client  # pylint: disable=global-statement
    if _tavily_client is None:
        api_key = os.getenv("TAVILY_API_KEY")
        if not api_key:
            raise RuntimeError("TAVILY_API_KEY is not set on the agent server")
        _tavily_client = TavilyClient(api_key=api_key)
    return _tavily_client


# Async version of Tavily search that runs the synchronous client in a thread pool
async def async_tavily_search(query: str) -> Dict[str, Any]:
    """Asynchronous wrapper for Tavily search API"""
    loop = asyncio.get_event_loop()
    tavily_client = get_tavily_client()
    try:
        # Run the synchronous tavily_client.search in a thread pool
        return await loop.run_in_executor(
            None,
            lambda: tavily_client.search(
                query=query,
                search_depth="advanced",
                include_answer=True,
                max_results=10,
            ),
        )
    except Exception as e:
        # The chat shows this after "Search failed", so name the service rather
        # than repeat that the search failed.
        raise RuntimeError(f"Tavily: {e}") from e


def found_urls(search_results: Iterable[Any]) -> set[str]:
    """Every result URL the successful searches returned."""
    urls: set[str] = set()
    for search_result in search_results:
        if not isinstance(search_result, dict):
            continue
        for item in search_result.get("results") or []:
            url = item.get("url") if isinstance(item, dict) else None
            if isinstance(url, str) and url:
                urls.add(url)
    return urls


def keep_found_resources(
    resources: List[Dict[str, Any]], urls: set[str]
) -> List[Dict[str, Any]]:
    """
    Keep only the resources whose URL a search returned. ExtractResources is a
    forced tool call, so when the results hold little the model can make up
    URLs to fill the 3-5 it was asked for; the canvas presents every resource
    as a real source.
    """
    kept = []
    for resource in resources:
        url = resource.get("url") if isinstance(resource, dict) else None
        if isinstance(url, str) and url in urls:
            kept.append(resource)
        else:
            logger.warning("Dropped a resource that no search returned: %r", url)
    return kept


async def search_node(state: AgentState, config: RunnableConfig):
    """
    The search node is responsible for searching the internet for resources.
    """

    ai_message = cast(AIMessage, state["messages"][-1])
    tool_call_id = ai_message.tool_calls[0]["id"]

    state["resources"] = state.get("resources", [])
    state["logs"] = state.get("logs", [])
    queries = ai_message.tool_calls[0]["args"]["queries"]

    for query in queries:
        state["logs"].append({"message": f"Search for {query}", "done": False})

    await copilotkit_emit_state(config, state)

    # Use asyncio.gather to run multiple searches in parallel
    tasks = [async_tavily_search(query) for query in queries]
    results = await asyncio.gather(*tasks, return_exceptions=True)

    search_results: List[Dict[str, Any]] = []
    # (query, reason) for each search that raised.
    failures: List[tuple[str, str]] = []
    for i, (query, result) in enumerate(zip(queries, results)):
        if isinstance(result, Exception):
            reason = str(result).rstrip(".") or type(result).__name__
            logger.warning("Search for %r failed: %s", query, reason)
            failures.append((query, reason))
        else:
            search_results.append(result)

        state["logs"][i]["done"] = True
        await copilotkit_emit_state(config, state)

    # The ToolMessage texts below are parsed by SearchRow in
    # src/components/ToolRows.tsx (SEARCH_FAILED and SOME_SEARCHES_FAILED), and
    # agents/typescript/src/search.ts writes the same sentences. Change all three
    # together.
    if failures and not search_results:
        # Every query failed (for example, TAVILY_API_KEY is missing or invalid).
        # There is nothing to cite, so skip ExtractResources, which would
        # otherwise be forced to name sources, and tell the chat model to report
        # the failure. The chat prompt (src/lib/chat.py) backs this up: no new
        # search and no report after a failed search.
        state["logs"] = []
        await copilotkit_emit_state(config, state)
        reasons = "; ".join(sorted({reason for _, reason in failures}))
        state["messages"].append(
            ToolMessage(
                tool_call_id=tool_call_id,
                content=(
                    f"Search failed: {reasons}. Do not retry the search, and do "
                    "not write or update the report. Tell the user that web "
                    "search failed and why."
                ),
            )
        )
        return state

    failure_note = ""
    if failures:
        failure_note = (
            " Some searches failed: "
            + "; ".join(f'"{query}" ({reason})' for query, reason in failures)
            + "."
        )

    urls = found_urls(search_results)
    resources: List[Dict[str, Any]] = []
    if urls:
        config = copilotkit_customize_config(
            config,
            emit_intermediate_state=[
                {
                    "state_key": "resources",
                    "tool": "ExtractResources",
                    "tool_argument": "resources",
                }
            ],
        )

        model = get_model(state)
        ainvoke_kwargs = {}
        if model.__class__.__name__ in ["ChatOpenAI"]:
            ainvoke_kwargs["parallel_tool_calls"] = False

        # figure out which resources to use
        response = await model.bind_tools(
            [ExtractResources], tool_choice="ExtractResources", **ainvoke_kwargs
        ).ainvoke(
            [
                SystemMessage(
                    content="""
            You need to extract the 3-5 most relevant resources from the following search results.
            Only use URLs that appear in the search results, copied exactly. Never make up a URL.
            If fewer than 3 results are relevant, extract fewer.
            """
                ),
                *state["messages"],
                ToolMessage(
                    tool_call_id=tool_call_id,
                    content=f"Performed search: {search_results}",
                ),
            ],
            config,
        )

        ai_message_response = cast(AIMessage, response)
        resources = keep_found_resources(
            ai_message_response.tool_calls[0]["args"]["resources"], urls
        )

    state["logs"] = []
    state["resources"].extend(resources)
    # Emit after the filter so the canvas drops any URL the model streamed in
    # that no search returned.
    await copilotkit_emit_state(config, state)

    state["messages"].append(
        ToolMessage(
            tool_call_id=tool_call_id,
            content=f"Added the following resources: {resources}.{failure_note}",
        )
    )

    return state

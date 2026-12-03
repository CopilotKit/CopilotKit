"""Search node behaviour when Tavily is missing, failing, or partly failing."""

import logging
import re
from unittest.mock import AsyncMock

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from src.lib import chat, search

# The pattern SearchRow uses in src/components/ToolRows.tsx to read an
# all-failed result. Kept here so a wording change on either side fails a test.
SEARCH_FAILED = re.compile(r"^Search failed: ([\s\S]*?)\.(?: Do not retry|$)")
SOME_SEARCHES_FAILED = re.compile(r"\. Some searches failed: ([\s\S]+?)\.?$")


@pytest.fixture(autouse=True)
def no_tavily_key(monkeypatch):
    """Start every test without a Tavily key or a cached client."""
    monkeypatch.delenv("TAVILY_API_KEY", raising=False)
    monkeypatch.setattr(search, "_tavily_client", None)
    monkeypatch.setattr(search, "copilotkit_emit_state", AsyncMock())


def search_state(queries):
    """A state whose last message asks for the given searches."""
    return {
        "messages": [
            HumanMessage(content="How long do penguins live?", id="human-1"),
            AIMessage(
                content="",
                id="ai-1",
                tool_calls=[
                    {"id": "call-1", "name": "Search", "args": {"queries": queries}}
                ],
            ),
        ],
        "resources": [],
        "logs": [],
        "model": "openai",
    }


class FakeModel:
    """Stands in for the chat model; returns a fixed ExtractResources call."""

    def __init__(self, resources):
        self.resources = resources
        self.prompts = []

    def bind_tools(self, *_args, **_kwargs):
        return self

    async def ainvoke(self, messages, _config):
        self.prompts.append(messages)
        return AIMessage(
            content="",
            tool_calls=[
                {
                    "id": "call-extract",
                    "name": "ExtractResources",
                    "args": {"resources": self.resources},
                }
            ],
        )


@pytest.mark.asyncio
async def test_missing_key_raises_a_clear_message():
    with pytest.raises(
        RuntimeError, match="TAVILY_API_KEY is not set on the agent server"
    ):
        await search.async_tavily_search("penguin lifespan")


@pytest.mark.asyncio
async def test_all_searches_failing_reports_the_failure(monkeypatch, caplog):
    def no_model(_state):
        raise AssertionError("ExtractResources must not run when every search failed")

    monkeypatch.setattr(search, "get_model", no_model)
    state = search_state(["penguin lifespan", "emperor penguin age"])

    with caplog.at_level(logging.WARNING, logger=search.__name__):
        result = await search.search_node(state, {})

    message = result["messages"][-1]
    assert isinstance(message, ToolMessage)
    assert message.tool_call_id == "call-1"
    assert message.content == (
        "Search failed: TAVILY_API_KEY is not set on the agent server. "
        "Do not retry the search, and do not write or update the report. "
        "Tell the user that web search failed and why."
    )
    match = SEARCH_FAILED.match(message.content)
    assert match and match.group(1) == "TAVILY_API_KEY is not set on the agent server"
    assert result["resources"] == []
    assert result["logs"] == []
    assert search.copilotkit_emit_state.await_count >= 1
    failed = [r.getMessage() for r in caplog.records if "failed" in r.getMessage()]
    assert len(failed) == 2
    assert "'penguin lifespan'" in failed[0]

    # The chat node then keeps Search and WriteReport out of reach.
    assert chat.search_failed_this_turn(result["messages"])


def test_a_new_user_message_lifts_the_failed_search_guard():
    messages = [
        ToolMessage(
            tool_call_id="call-1", content="Search failed: no key. Do not retry"
        ),
        HumanMessage(content="I added the key, try again"),
    ]
    assert not chat.search_failed_this_turn(messages)


def test_url_filter_drops_invented_urls(caplog):
    urls = search.found_urls(
        [
            {
                "results": [
                    {"url": "https://example.org/penguins", "title": "Penguins"},
                    {"url": "https://example.org/emperor", "title": "Emperor"},
                ]
            }
        ]
    )
    extracted = [
        {
            "url": "https://example.org/penguins",
            "title": "Penguins",
            "description": "Real",
        },
        {
            "url": "https://made-up.example/penguins",
            "title": "Invented",
            "description": "Fake",
        },
    ]

    with caplog.at_level(logging.WARNING, logger=search.__name__):
        kept = search.keep_found_resources(extracted, urls)

    assert kept == [extracted[0]]
    assert "https://made-up.example/penguins" in caplog.text


@pytest.mark.asyncio
async def test_partial_failure_keeps_only_found_urls_and_names_the_failed_query(
    monkeypatch,
):
    async def fake_search(query):
        if query == "broken query":
            raise RuntimeError("Tavily: rate limited")
        return {
            "results": [{"url": "https://example.org/penguins", "title": "Penguins"}]
        }

    model = FakeModel(
        [
            {
                "url": "https://example.org/penguins",
                "title": "Penguins",
                "description": "Real",
            },
            {
                "url": "https://made-up.example/a",
                "title": "Invented",
                "description": "Fake",
            },
        ]
    )
    monkeypatch.setattr(search, "async_tavily_search", fake_search)
    monkeypatch.setattr(search, "get_model", lambda _state: model)

    result = await search.search_node(
        search_state(["penguin lifespan", "broken query"]), {}
    )

    assert [r["url"] for r in result["resources"]] == ["https://example.org/penguins"]
    content = result["messages"][-1].content
    assert content.startswith("Added the following resources: [")
    assert "made-up.example" not in content
    match = SOME_SEARCHES_FAILED.search(content)
    assert match and match.group(1) == '"broken query" (Tavily: rate limited)'
    assert (
        "Only use URLs that appear in the search results" in model.prompts[0][0].content
    )


@pytest.mark.asyncio
async def test_results_without_urls_skip_extraction(monkeypatch):
    async def empty_search(_query):
        return {"results": []}

    def no_model(_state):
        raise AssertionError("ExtractResources must not run without any URL to pick")

    monkeypatch.setattr(search, "async_tavily_search", empty_search)
    monkeypatch.setattr(search, "get_model", no_model)

    result = await search.search_node(search_state(["penguin lifespan"]), {})

    assert result["resources"] == []
    assert result["messages"][-1].content == "Added the following resources: []."

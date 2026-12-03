"""How the chat node ends a turn after a report or a failed search."""

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from src.lib import chat


class FakeModel:
    """Stands in for the chat model; records the tools and returns a fixed reply."""

    def __init__(self, reply: AIMessage):
        self.reply = reply
        self.bound_tools: list[list[str]] = []
        self.prompts = []

    def bind_tools(self, tools, **_kwargs):
        self.bound_tools.append([t.name for t in tools])
        return self

    async def ainvoke(self, messages, _config):
        self.prompts.append(messages)
        return self.reply


def after_tool(name: str, result: str):
    """A state whose last messages are a tool call and its result."""
    return {
        "messages": [
            HumanMessage(content="How long do penguins live?", id="human-1"),
            AIMessage(
                content="",
                id="ai-1",
                tool_calls=[{"id": "call-1", "name": name, "args": {}}],
            ),
            ToolMessage(tool_call_id="call-1", content=result, id="tool-1"),
        ],
        "resources": [],
        "model": "openai",
    }


@pytest.fixture
def model(monkeypatch):
    fake = FakeModel(AIMessage(content="", id="ai-2"))
    monkeypatch.setattr(chat, "get_model", lambda _state: fake)
    return fake


@pytest.mark.asyncio
async def test_after_the_report_the_turn_ends_in_words(model):
    command = await chat.chat_node(after_tool("WriteReport", "Report written."), {})

    assert model.bound_tools[0] == ["WriteResearchQuestion", "DeleteResources"]
    assert command.goto == "__end__"
    assert command.update["messages"].content == chat.CLOSING_AFTER_REPORT


@pytest.mark.asyncio
async def test_after_a_failed_search_a_wordless_reply_still_explains_it(model):
    state = after_tool("Search", "Search failed: no key. Do not retry the search")

    command = await chat.chat_node(state, {})

    assert command.update["messages"].content == chat.CLOSING_AFTER_FAILED_SEARCH


@pytest.mark.asyncio
async def test_the_models_own_closing_sentence_is_kept(model):
    model.reply = AIMessage(content="Penguins live 15 to 20 years; the draft is ready.")

    command = await chat.chat_node(after_tool("WriteReport", "Report written."), {})

    assert command.update["messages"].content == (
        "Penguins live 15 to 20 years; the draft is ready."
    )


@pytest.mark.asyncio
async def test_the_prompt_asks_for_the_question_first_and_a_closing_reply(model):
    model.reply = AIMessage(content="Hello")
    state = {
        "messages": [HumanMessage(content="How long do penguins live?")],
        "resources": [],
        "model": "openai",
    }

    await chat.chat_node(state, {})

    prompt = model.prompts[0][0].content
    assert "first call WriteResearchQuestion" in prompt
    assert "Research Draft panel" in prompt
    assert model.bound_tools[0] == [
        "Search",
        "WriteReport",
        "WriteResearchQuestion",
        "DeleteResources",
    ]

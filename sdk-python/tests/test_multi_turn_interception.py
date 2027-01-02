"""Frontend tool calls intercepted in several turns of one run."""

from collections.abc import Callable
from unittest.mock import MagicMock

import pytest
from langchain.agents import create_agent
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.checkpoint.memory import MemorySaver

from copilotkit import CopilotKitMiddleware


def _call(name: str, call_id: str) -> dict:
    return {"name": name, "id": call_id, "args": {}, "type": "tool_call"}


def _turn(message_id: str | None, *tool_calls: dict) -> AIMessage:
    return AIMessage(
        id=message_id,
        content="" if tool_calls else "done",
        tool_calls=list(tool_calls),
    )


class _ScriptedModel(GenericFakeChatModel):
    seen: list = []

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, *args, **kwargs):
        self.seen.append(messages)
        return super()._generate(messages, *args, **kwargs)


class _Thread:
    def __init__(self) -> None:
        self.checkpointer = MemorySaver()
        self.config = {"configurable": {"thread_id": "thread-1"}}

    def agent(self, script: list[AIMessage], backend: Callable[[], str] = lambda: "ok"):
        @tool
        def B1() -> str:
            """Backend tool."""
            return backend()

        self.model = _ScriptedModel(messages=iter(script), seen=[])
        return create_agent(
            self.model,
            [B1],
            middleware=[CopilotKitMiddleware()],
            checkpointer=self.checkpointer,
        )

    def state(self) -> dict:
        reader = create_agent(
            _ScriptedModel(messages=iter([])),
            middleware=[CopilotKitMiddleware()],
            checkpointer=self.checkpointer,
        )
        return reader.get_state(self.config).values

    def run(self, script: list[AIMessage], messages: list, **agent_options) -> dict:
        actions = [{"name": name, "parameters": {}} for name in ("F1", "F2", "F3")]
        copilotkit = {**self.state().get("copilotkit", {}), "actions": actions}
        self.agent(script, **agent_options).invoke(
            {"messages": messages, "copilotkit": copilotkit}, self.config
        )
        return self.state()


def _tool_calls(messages: list) -> dict[str, list[str]]:
    return {
        message.id: [call["id"] for call in message.tool_calls]
        for message in messages
        if isinstance(message, AIMessage)
    }


def _failing_backend() -> str:
    raise RuntimeError("backend down")


@pytest.mark.parametrize(
    ("script", "expected"),
    [
        pytest.param(
            [_turn("ai-1", _call("F1", "f1"), _call("B1", "b1")), _turn("ai-2")],
            {"ai-1": ["f1", "b1"], "ai-2": []},
            id="one-mixed-turn",
        ),
        pytest.param(
            [
                _turn("ai-1", _call("F1", "f1"), _call("B1", "b1")),
                _turn("ai-2", _call("F2", "f2")),
            ],
            {"ai-1": ["f1", "b1"], "ai-2": ["f2"]},
            id="mixed-then-frontend-only",
        ),
        pytest.param(
            [
                _turn("ai-1", _call("F1", "f1"), _call("B1", "b1")),
                _turn("ai-2", _call("B1", "b2")),
                _turn("ai-3", _call("F2", "f2"), _call("B1", "b3")),
                _turn("ai-4", _call("B1", "b4")),
                _turn("ai-5", _call("F3", "f3"), _call("B1", "b5")),
                _turn("ai-6"),
            ],
            {
                "ai-1": ["f1", "b1"],
                "ai-2": ["b2"],
                "ai-3": ["f2", "b3"],
                "ai-4": ["b4"],
                "ai-5": ["f3", "b5"],
                "ai-6": [],
            },
            id="three-mixed-with-backend-only-between",
        ),
    ],
)
def test_every_intercepted_call_is_restored(script, expected):
    state = _Thread().run(script, [HumanMessage("go")])

    assert _tool_calls(state["messages"]) == expected
    assert state["copilotkit"]["intercepted_tool_calls"] is None
    assert state["copilotkit"]["original_ai_message_id"] is None
    assert state["copilotkit"]["original_tool_calls"] is None
    assert state["copilotkit"].get("earlier_interceptions") is None


def test_every_model_call_sees_all_earlier_frontend_calls():
    thread = _Thread()
    agent_input = [
        _turn("ai-1", _call("F1", "f1"), _call("B1", "b1")),
        _turn("ai-2", _call("F2", "f2"), _call("B1", "b2")),
        _turn("ai-3"),
    ]
    thread.run(agent_input, [HumanMessage("go")])

    last_input = thread.model.seen[-1]
    assert _tool_calls(last_input) == {"ai-1": ["f1", "b1"], "ai-2": ["f2", "b2"]}
    assert [m.tool_call_id for m in last_input if isinstance(m, ToolMessage)] == [
        "f1",
        "b1",
        "f2",
        "b2",
    ]


@pytest.mark.parametrize("message_id", [None, ""])
def test_calls_are_restored_when_the_model_returns_no_message_id(message_id):
    state = _Thread().run(
        [
            _turn(message_id, _call("F1", "f1"), _call("B1", "b1")),
            _turn("ai-2", _call("F2", "f2")),
        ],
        [HumanMessage("go")],
    )

    assert list(_tool_calls(state["messages"]).values()) == [["f1", "b1"], ["f2"]]


def test_call_saved_by_a_release_without_earlier_interceptions_is_restored():
    middleware = CopilotKitMiddleware()
    runtime = MagicMock(name="runtime")

    following = middleware.after_model(
        {
            "messages": [_turn("ai-1"), _turn("ai-2", _call("F2", "f2"))],
            "copilotkit": {
                "actions": [{"name": "F2"}],
                "intercepted_tool_calls": [_call("F1", "f1")],
                "original_ai_message_id": "ai-1",
            },
        },
        runtime,
    )
    restored = middleware.after_agent(following, runtime)

    assert _tool_calls(restored["messages"]) == {"ai-1": ["f1"], "ai-2": ["f2"]}


def test_regenerated_message_keeps_only_its_newest_interception():
    middleware = CopilotKitMiddleware()
    runtime = MagicMock(name="runtime")
    actions = [{"name": "F1"}, {"name": "F2"}]

    first = middleware.after_model(
        {
            "messages": [_turn("ai-1", _call("F1", "f1"))],
            "copilotkit": {"actions": actions},
        },
        runtime,
    )
    second = middleware.after_model(
        {**first, "messages": [_turn("ai-1", _call("F2", "f2"))]}, runtime
    )
    restored = middleware.after_agent(second, runtime)

    assert _tool_calls(restored["messages"]) == {"ai-1": ["f2"]}


@pytest.mark.parametrize(
    ("kept_id", "kept_call", "removed_id", "removed_call"),
    [
        pytest.param("ai-2", "F2", "ai-1", "F1", id="earlier-removed"),
        pytest.param("ai-1", "F1", "ai-2", "F2", id="newest-removed"),
    ],
)
def test_call_whose_message_was_removed_stays_saved(
    kept_id, kept_call, removed_id, removed_call
):
    first, second = _call("F1", "f1"), _call("F2", "f2")

    restored = CopilotKitMiddleware().after_agent(
        {
            "messages": [_turn(kept_id)],
            "copilotkit": {
                "earlier_interceptions": [
                    {
                        "intercepted_tool_calls": [first],
                        "original_ai_message_id": "ai-1",
                        "original_tool_calls": [first],
                    }
                ],
                "intercepted_tool_calls": [second],
                "original_ai_message_id": "ai-2",
                "original_tool_calls": [second],
            },
        },
        MagicMock(name="runtime"),
    )

    removed = _call(removed_call, removed_call.lower())
    assert _tool_calls(restored["messages"]) == {kept_id: [kept_call.lower()]}
    assert restored["copilotkit"] == {
        "intercepted_tool_calls": None,
        "original_ai_message_id": None,
        "original_tool_calls": None,
        "earlier_interceptions": [
            {
                "intercepted_tool_calls": [removed],
                "original_ai_message_id": removed_id,
                "original_tool_calls": [removed],
            }
        ],
    }


_RENAMED = "renamed"


def _tool_calls_with_new_ids_marked(messages: list) -> dict[str, list[str]]:
    return {
        message_id: [
            call_id if call_id.startswith("call_") else _RENAMED for call_id in ids
        ]
        for message_id, ids in _tool_calls(messages).items()
    }


@pytest.mark.parametrize(
    ("script", "expected"),
    [
        pytest.param(
            [
                _turn("ai-1", _call("F1", "call_0"), _call("B1", "call_1")),
                _turn("ai-2", _call("F2", "call_0")),
            ],
            {"ai-1": ["call_0", "call_1"], "ai-2": [_RENAMED]},
            id="two-turns",
        ),
        pytest.param(
            [
                _turn("ai-1", _call("F1", "call_0"), _call("B1", "call_1")),
                _turn("ai-2", _call("F2", "call_0"), _call("B1", "call_1")),
                _turn("ai-3", _call("F3", "call_0")),
            ],
            {
                "ai-1": ["call_0", "call_1"],
                "ai-2": [_RENAMED, "call_1"],
                "ai-3": [_RENAMED],
            },
            id="three-turns",
        ),
        pytest.param(
            [
                _turn("ai-1", _call("B1", "call_0")),
                _turn("ai-2", _call("F2", "call_0")),
            ],
            {"ai-1": ["call_0"], "ai-2": [_RENAMED]},
            id="earlier-backend-call",
        ),
        pytest.param(
            [
                _turn("ai-1", _call("F1", "call_0"), _call("B1", "call_1")),
                _turn("ai-2", _call("B1", "call_0")),
                _turn("ai-3"),
            ],
            {"ai-1": [_RENAMED, "call_1"], "ai-2": ["call_0"], "ai-3": []},
            id="later-backend-call",
        ),
        pytest.param(
            [_turn("ai-1", _call("F1", "call_0"), _call("F2", "call_0"))],
            {"ai-1": ["call_0", _RENAMED]},
            id="frontend-call-in-same-message",
        ),
        pytest.param(
            [
                _turn("ai-1", _call("F1", "call_0"), _call("B1", "call_0")),
                _turn("ai-2"),
            ],
            {"ai-1": [_RENAMED, "call_0"], "ai-2": []},
            id="backend-call-in-same-message",
        ),
    ],
)
def test_frontend_call_that_repeats_a_call_id_gets_its_own(script, expected):
    messages = _Thread().run(script, [HumanMessage("go")])["messages"]

    assert _tool_calls_with_new_ids_marked(messages) == expected
    ids = [call_id for calls in _tool_calls(messages).values() for call_id in calls]
    frontend_ids = [call_id for call_id in ids if call_id != "call_1"]
    assert len(set(frontend_ids)) == len(frontend_ids)


def test_frontend_call_that_repeats_a_call_id_of_an_earlier_run_gets_its_own():
    thread = _Thread()
    thread.run([_turn("ai-1", _call("F1", "call_0"))], [HumanMessage("go")])

    state = thread.run(
        [_turn("ai-2", _call("F2", "call_0"))],
        [ToolMessage("shown", tool_call_id="call_0"), HumanMessage("again")],
    )

    assert _tool_calls_with_new_ids_marked(state["messages"]) == {
        "ai-1": ["call_0"],
        "ai-2": [_RENAMED],
    }


def test_repeated_call_id_is_kept_on_the_call_the_browser_answered():
    first, second = _call("F1", "call_0"), _call("F2", "call_0")

    restored = CopilotKitMiddleware().after_agent(
        {
            "messages": [
                _turn("ai-1"),
                ToolMessage("shown", tool_call_id="call_0"),
                _turn("ai-2"),
            ],
            "copilotkit": {
                "earlier_interceptions": [
                    {
                        "intercepted_tool_calls": [first],
                        "original_ai_message_id": "ai-1",
                        "original_tool_calls": [first],
                    }
                ],
                "intercepted_tool_calls": [second],
                "original_ai_message_id": "ai-2",
                "original_tool_calls": [second],
            },
        },
        MagicMock(name="runtime"),
    )

    assert _tool_calls_with_new_ids_marked(restored["messages"]) == {
        "ai-1": ["call_0"],
        "ai-2": [_RENAMED],
    }


@pytest.mark.parametrize(
    ("block_type", "id_key", "metadata"),
    [
        pytest.param("tool_use", "id", {}, id="tool_use"),
        pytest.param("function_call", "call_id", {}, id="function_call"),
        pytest.param("tool_call", "id", {"output_version": "v1"}, id="tool_call"),
    ],
)
def test_renamed_call_gets_the_same_id_in_its_content_block(
    block_type, id_key, metadata
):
    names = ["F1", "B1", "F1", "F2"]
    calls = [_call(name, "call_0") for name in names]
    blocks = [{"type": block_type, "name": name, id_key: "call_0"} for name in names]
    message = AIMessage(
        id="ai-1",
        content=[{"type": "text", "text": "on it"}, *blocks],
        tool_calls=calls,
        response_metadata=metadata,
    )

    restored = CopilotKitMiddleware().after_agent(
        {
            "messages": [message, ToolMessage("ok", tool_call_id="call_0", name="B1")],
            "copilotkit": {
                "intercepted_tool_calls": [c for c in calls if c["name"] != "B1"],
                "original_ai_message_id": "ai-1",
                "original_tool_calls": calls,
            },
        },
        MagicMock(name="runtime"),
    )["messages"][0]

    ids = [call["id"] for call in restored.tool_calls]
    assert restored.content[0] == {"type": "text", "text": "on it"}
    assert [block[id_key] for block in restored.content[1:]] == ids
    assert [call_id == "call_0" for call_id in ids] == [False, True, False, False]
    assert len(set(ids)) == 4


@pytest.fixture
def failed_thread() -> _Thread:
    thread = _Thread()
    with pytest.raises(RuntimeError, match="backend down"):
        thread.run(
            [_turn("ai-1", _call("F1", "f1"), _call("B1", "b1"))],
            [HumanMessage("go")],
            backend=_failing_backend,
        )
    assert thread.state()["copilotkit"]["original_ai_message_id"] == "ai-1"
    return thread


@pytest.mark.parametrize(
    ("reply", "expected"),
    [
        pytest.param(_turn("ai-2"), [], id="text"),
        pytest.param(_turn("ai-2", _call("F2", "f2")), ["f2"], id="frontend-call"),
    ],
)
def test_unfinished_run_does_not_leak_into_the_next_run(failed_thread, reply, expected):
    state = failed_thread.run(
        [reply],
        [ToolMessage("failed", tool_call_id="b1"), HumanMessage("again")],
    )

    assert _tool_calls(state["messages"]) == {"ai-1": ["b1"], "ai-2": expected}
    assert len(state["copilotkit"]["actions"]) == 3


def test_unfinished_run_keeps_calls_the_client_already_answered(failed_thread):
    state = failed_thread.run(
        [_turn("ai-2")],
        [
            ToolMessage("failed", tool_call_id="b1"),
            ToolMessage("shown", tool_call_id="f1"),
        ],
    )

    assert _tool_calls(state["messages"]) == {"ai-1": ["f1", "b1"], "ai-2": []}


@pytest.mark.parametrize("saves_original", [True, False], ids=["current", "legacy"])
@pytest.mark.parametrize(
    ("sent", "answers", "expected"),
    [
        pytest.param([_call("F1", "f1")], [], [], id="frontend-only-unanswered"),
        pytest.param(
            [_call("F1", "f1"), _call("B1", "b1")], ["b1"], ["b1"], id="unanswered"
        ),
        pytest.param(
            [_call("F1", "f1"), _call("B1", "b1")],
            ["f1", "b1"],
            ["f1", "b1"],
            id="answered",
        ),
    ],
)
def test_full_message_sent_again_keeps_only_answered_frontend_calls(
    saves_original, sent, answers, expected
):
    saved = {
        "intercepted_tool_calls": [_call("F1", "f1")],
        "original_ai_message_id": "ai-1",
    }
    if saves_original:
        saved["original_tool_calls"] = sent

    settled = CopilotKitMiddleware().before_agent(
        {
            "messages": [
                _turn("ai-1", *sent),
                *(ToolMessage("ok", tool_call_id=call_id) for call_id in answers),
            ],
            "copilotkit": saved,
        },
        MagicMock(name="runtime"),
    )

    assert _tool_calls(settled["messages"]) == {"ai-1": expected}


def test_result_of_an_earlier_turn_does_not_answer_a_reused_call_id():
    frontend, backend = _call("F2", "call_0"), _call("B1", "call_1")

    settled = CopilotKitMiddleware().before_agent(
        {
            "messages": [
                _turn("ai-1", _call("F1", "call_0")),
                ToolMessage("shown", tool_call_id="call_0"),
                _turn("ai-2", backend),
                ToolMessage("failed", tool_call_id="call_1"),
            ],
            "copilotkit": {
                "intercepted_tool_calls": [frontend],
                "original_ai_message_id": "ai-2",
                "original_tool_calls": [frontend, backend],
            },
        },
        MagicMock(name="runtime"),
    )

    assert _tool_calls(settled["messages"]) == {
        "ai-1": ["call_0"],
        "ai-2": ["call_1"],
    }


def test_two_answered_turns_that_reused_one_call_id_are_both_restored():
    first, second = _call("F1", "call_0"), _call("F2", "call_0")

    settled = CopilotKitMiddleware().before_agent(
        {
            "messages": [
                _turn("ai-1"),
                _turn("ai-2"),
                ToolMessage("one", tool_call_id="call_0"),
                ToolMessage("two", tool_call_id="call_0"),
            ],
            "copilotkit": {
                "earlier_interceptions": [
                    {
                        "intercepted_tool_calls": [first],
                        "original_ai_message_id": "ai-1",
                        "original_tool_calls": [first],
                    }
                ],
                "intercepted_tool_calls": [second],
                "original_ai_message_id": "ai-2",
                "original_tool_calls": [second],
            },
        },
        MagicMock(name="runtime"),
    )

    assert _tool_calls(settled["messages"]) == {"ai-1": ["call_0"], "ai-2": ["call_0"]}


@pytest.mark.parametrize(
    ("block_type", "id_key", "metadata"),
    [
        pytest.param("tool_use", "id", {}, id="tool_use"),
        pytest.param("function_call", "call_id", {}, id="function_call"),
        pytest.param("tool_call", "id", {"output_version": "v1"}, id="tool_call"),
    ],
)
def test_dropped_call_loses_its_content_block(block_type, id_key, metadata):
    calls = [_call(name, "call_0") for name in ("F1", "B1")]
    blocks = [{"type": block_type, "name": c["name"], id_key: c["id"]} for c in calls]

    settled = CopilotKitMiddleware().before_agent(
        {
            "messages": [
                AIMessage(
                    id="ai-1",
                    content=[{"type": "text", "text": "on it"}, *blocks],
                    tool_calls=calls,
                    response_metadata=metadata,
                ),
                ToolMessage("ok", tool_call_id="call_0", name="B1"),
            ],
            "copilotkit": {
                "intercepted_tool_calls": [calls[0]],
                "original_ai_message_id": "ai-1",
                "original_tool_calls": calls,
            },
        },
        MagicMock(name="runtime"),
    )["messages"][0]

    assert [call["name"] for call in settled.tool_calls] == ["B1"]
    assert settled.content == [{"type": "text", "text": "on it"}, blocks[1]]


_SHARED_ID = ("F1", "B1")


@pytest.mark.parametrize("saves_original", [True, False], ids=["current", "legacy"])
@pytest.mark.parametrize(
    ("names", "answers", "expected"),
    [
        pytest.param(_SHARED_ID, ["B1", "F1"], ["F1", "B1"], id="both-named"),
        pytest.param(_SHARED_ID, [None, None], ["F1", "B1"], id="both-unnamed"),
        pytest.param(_SHARED_ID, [None, "B1"], ["F1", "B1"], id="backend-and-unnamed"),
        pytest.param(_SHARED_ID, ["F1"], ["F1", "B1"], id="frontend-only"),
        pytest.param(_SHARED_ID, ["B1"], ["B1"], id="backend-only"),
        pytest.param(_SHARED_ID, ["B1", "B1"], ["B1"], id="backend-twice"),
        pytest.param(_SHARED_ID, [None], ["B1"], id="one-unnamed"),
        pytest.param(("F1", "F1"), ["F1"], ["F1"], id="same-tool-twice"),
    ],
)
def test_calls_that_share_an_id_keep_what_was_answered(
    saves_original, names, answers, expected
):
    calls = [_call(name, "call_0") for name in names]
    saved = {
        "intercepted_tool_calls": [c for c in calls if c["name"] != "B1"],
        "original_ai_message_id": "ai-1",
    }
    if saves_original:
        saved["original_tool_calls"] = calls

    settled = CopilotKitMiddleware().before_agent(
        {
            "messages": [
                _turn("ai-1", *calls),
                *(ToolMessage("ok", tool_call_id="call_0", name=n) for n in answers),
            ],
            "copilotkit": saved,
        },
        MagicMock(name="runtime"),
    )

    assert [call["name"] for call in settled["messages"][0].tool_calls] == expected


@pytest.mark.parametrize("names", [("F1", "B1"), ("B1", "F1")])
def test_late_backend_result_leaves_the_first_one_to_the_frontend_call(names):
    calls = [_call(name, "call_0") for name in names]

    settled = CopilotKitMiddleware().before_agent(
        {
            "messages": [
                _turn("ai-1", *calls),
                ToolMessage("shown", tool_call_id="call_0"),
                HumanMessage("again"),
                ToolMessage("ok", tool_call_id="call_0", name="B1"),
            ],
            "copilotkit": {
                "intercepted_tool_calls": [_call("F1", "call_0")],
                "original_ai_message_id": "ai-1",
                "original_tool_calls": calls,
            },
        },
        MagicMock(name="runtime"),
    )

    assert _tool_calls(settled["messages"]) == {"ai-1": ["call_0", "call_0"]}


def test_late_result_answers_the_older_call_it_names():
    first, second = _call("F1", "call_0"), _call("F2", "call_0")

    settled = CopilotKitMiddleware().before_agent(
        {
            "messages": [
                _turn("ai-1"),
                _turn("ai-2"),
                ToolMessage("shown", tool_call_id="call_0", name="F1"),
            ],
            "copilotkit": {
                "earlier_interceptions": [
                    {
                        "intercepted_tool_calls": [first],
                        "original_ai_message_id": "ai-1",
                        "original_tool_calls": [first],
                    }
                ],
                "intercepted_tool_calls": [second],
                "original_ai_message_id": "ai-2",
                "original_tool_calls": [second],
            },
        },
        MagicMock(name="runtime"),
    )

    assert _tool_calls(settled["messages"]) == {"ai-1": ["call_0"], "ai-2": []}


def test_interceptions_survive_a_resume_of_the_same_run(failed_thread):
    failed_thread.agent([_turn("ai-2", _call("F2", "f2"))]).invoke(
        None, failed_thread.config
    )

    state = failed_thread.state()
    assert _tool_calls(state["messages"]) == {"ai-1": ["f1", "b1"], "ai-2": ["f2"]}

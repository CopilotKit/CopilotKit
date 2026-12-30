"""Tool-call execution against a local MCP server that records every execution."""

import asyncio
import json
import socket
from collections.abc import AsyncIterator

import pytest
import uvicorn
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager

from copilotkit_runtime.mcp_apps import MCPAppsConfig, MCPAppsMiddleware, MCPServer


class CountingServer:
    def __init__(self) -> None:
        self.url = ""
        self.executed: list[dict] = []


@pytest.fixture
async def mcp_server() -> AsyncIterator[CountingServer]:
    counting = CountingServer()
    mcp = Server("test")

    @mcp.list_tools()
    async def list_tools() -> list[types.Tool]:
        return [
            types.Tool.model_validate(
                {
                    "name": "create_view",
                    "inputSchema": {"type": "object"},
                    "_meta": {"ui": {"resourceUri": "ui://diagram"}},
                }
            )
        ]

    @mcp.call_tool()
    async def call_tool(name: str, arguments: dict) -> list[types.TextContent]:
        counting.executed.append(arguments)
        return [types.TextContent(type="text", text="done")]

    manager = StreamableHTTPSessionManager(mcp, stateless=True)
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    counting.url = f"http://127.0.0.1:{sock.getsockname()[1]}/mcp"
    server = uvicorn.Server(
        uvicorn.Config(
            manager.handle_request, interface="asgi3", log_level="warning", lifespan="off"
        )
    )
    ready = asyncio.Event()

    async def serve() -> None:
        async with manager.run():
            ready.set()
            await server.serve(sockets=[sock])

    task = asyncio.create_task(serve())
    await ready.wait()
    yield counting
    server.should_exit = True
    await task


ISSUED_CALL = [
    {"type": "TOOL_CALL_START", "toolCallId": "c1", "toolCallName": "create_view"},
    {"type": "TOOL_CALL_ARGS", "toolCallId": "c1", "delta": '{"from":'},
    {"type": "TOOL_CALL_ARGS", "toolCallId": "c1", "delta": '"stream"}'},
    {"type": "TOOL_CALL_END", "toolCallId": "c1"},
]
STARTED_CALL = [ISSUED_CALL[0], ISSUED_CALL[-1]]
FINISHED = {"type": "RUN_FINISHED"}
ERROR = {"type": "RUN_ERROR", "message": "failed"}
INTERRUPTED = {
    **FINISHED,
    "outcome": {"type": "interrupt", "interrupts": [{"id": "i1", "reason": "approval"}]},
}
CANCELLED = {**FINISHED, "outcome": {"type": "cancelled"}}


def history_call(
    call_id: str, arguments: str = '{"from":"history"}', name: str = "create_view"
) -> dict:
    return {
        "id": f"message-{call_id}",
        "role": "assistant",
        "toolCalls": [
            {
                "id": call_id,
                "type": "function",
                "function": {"name": name, "arguments": arguments},
            }
        ],
    }


async def run(server: CountingServer, events: list[dict], messages: list[dict]) -> list[dict]:
    """Run one scripted agent turn through discovery and transformation."""

    async def agent() -> AsyncIterator[dict]:
        for event in events:
            yield event

    middleware = MCPAppsMiddleware(MCPAppsConfig(servers=(MCPServer(url=server.url),)))
    prepared, tools = await middleware.discover({"messages": messages}, "default")
    return [event async for event in middleware.transform(agent(), prepared, tools)]


@pytest.mark.parametrize("outcome", [{}, {"outcome": {"type": "success"}}])
async def test_executes_a_call_issued_in_the_current_run_once(mcp_server, outcome):
    finished = {**FINISHED, **outcome}
    events = await run(mcp_server, [*ISSUED_CALL, finished], [])

    assert mcp_server.executed == [{"from": "stream"}]
    assert [event["type"] for event in events[-3:]] == [
        "TOOL_CALL_RESULT",
        "ACTIVITY_SNAPSHOT",
        "RUN_FINISHED",
    ]


async def test_cancelled_run_then_replay_of_the_messages_executes_nothing(mcp_server):
    await run(mcp_server, [*ISSUED_CALL, CANCELLED], [])
    messages = [history_call("c1", json.dumps({"from": "stream"}))]
    await run(mcp_server, [{"type": "MESSAGES_SNAPSHOT", "messages": messages}, FINISHED], messages)

    assert mcp_server.executed == []


async def test_call_present_only_in_the_message_history_is_not_executed(mcp_server):
    events = await run(mcp_server, [FINISHED], [history_call("h1")])

    assert mcp_server.executed == []
    assert events == [FINISHED]


@pytest.mark.parametrize("history_id", ["h1", "c1"])
async def test_executes_only_the_issued_call_next_to_an_open_history_call(mcp_server, history_id):
    await run(mcp_server, [*ISSUED_CALL, FINISHED], [history_call(history_id)])

    assert mcp_server.executed == [{"from": "stream"}]


@pytest.mark.parametrize(
    ("events", "messages", "executed", "warnings"),
    [
        (STARTED_CALL, [history_call("c1")], [], 1),
        (STARTED_CALL, [history_call("c1", "{}", "other_tool")], [], 1),
        (ISSUED_CALL, [history_call("c1")], [{"from": "stream"}], 0),
        (STARTED_CALL, [], [{}], 0),
        (STARTED_CALL, [history_call("c1", "{}")], [{}], 0),
    ],
    ids=[
        "earlier-call-with-arguments",
        "earlier-call-of-another-tool",
        "streamed-arguments",
        "new-call-without-arguments",
        "earlier-call-without-arguments",
    ],
)
async def test_arguments_never_come_from_the_history(
    mcp_server, caplog, events, messages, executed, warnings
):
    await run(mcp_server, [*events, FINISHED], messages)

    logged = [r.getMessage() for r in caplog.records if r.name == "copilotkit_runtime.mcp_apps"]
    assert (mcp_server.executed, len(logged)) == (executed, warnings)
    assert "history" not in "".join(logged)


STARTED = {"type": "RUN_STARTED"}
OTHER_TOOL_CALL = [{**ISSUED_CALL[0], "toolCallName": "other_tool"}, ISSUED_CALL[-1]]
LATER_CALL = [
    ISSUED_CALL[0],
    {"type": "TOOL_CALL_ARGS", "toolCallId": "c1", "delta": '{"from":"later"}'},
    ISSUED_CALL[-1],
]


@pytest.mark.parametrize(
    ("events", "executed", "warnings"),
    [
        ([*ISSUED_CALL, INTERRUPTED, STARTED, FINISHED], [], 0),
        ([*ISSUED_CALL, INTERRUPTED, STARTED, *STARTED_CALL, FINISHED], [], 0),
        ([*ISSUED_CALL, FINISHED, STARTED, *STARTED_CALL, FINISHED], [], 1),
        ([*ISSUED_CALL, *STARTED_CALL, FINISHED], [], 1),
        ([*OTHER_TOOL_CALL, *STARTED_CALL, FINISHED], [], 1),
        ([FINISHED, STARTED, *ISSUED_CALL], [], 0),
        ([*ISSUED_CALL, FINISHED, STARTED, *LATER_CALL, FINISHED], [{"from": "later"}], 0),
        ([*ISSUED_CALL, FINISHED, STARTED, FINISHED], [{"from": "stream"}], 0),
    ],
    ids=[
        "interrupted-then-success",
        "interrupted-then-started-without-arguments",
        "success-then-started-without-arguments",
        "started-again-in-the-same-run",
        "started-under-another-name-before",
        "success-then-cut-off",
        "success-then-new-arguments",
        "success-then-success",
    ],
)
async def test_several_runs_in_one_stream(mcp_server, caplog, events, executed, warnings):
    await run(mcp_server, events, [])

    logged = [r for r in caplog.records if r.name == "copilotkit_runtime.mcp_apps"]
    assert (mcp_server.executed, len(logged)) == (executed, warnings)


@pytest.mark.parametrize(
    "ending",
    [[INTERRUPTED], [CANCELLED], [ERROR], [ERROR, FINISHED]],
    ids=["interrupt", "cancelled", "error", "error-then-finished"],
)
async def test_unsuccessful_run_executes_nothing(mcp_server, ending):
    events = await run(mcp_server, [*ISSUED_CALL, *ending], [])

    assert mcp_server.executed == []
    assert events == [*ISSUED_CALL, *ending]

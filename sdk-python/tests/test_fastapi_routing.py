"""Guard tests for v2 FastAPI route matching in copilotkit.integrations.fastapi.

The ``handler`` dispatches on ``re.match`` patterns evaluated in order. The v2
execute-agent pattern ``agent/([a-zA-Z0-9_-]+)`` is intentionally *not* anchored
with ``$`` so it also tolerates a trailing slash — but that same greediness makes
it match ``agent/<name>/state``, capturing ``<name>`` and dispatching to
``execute_agent`` before the dedicated ``agent/<name>/state`` get-state branch is
ever reached. These tests pin the intended routing for both v2 agent routes.

The app is driven via ``httpx.ASGITransport`` like the other endpoint tests;
``fastapi.testclient`` is avoided because its starlette dependency fails to
import on the Python 3.10 CI leg.
"""

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from copilotkit.integrations.fastapi import add_fastapi_endpoint


class _RecordingSDK:
    """Minimal duck-typed remote endpoint that records which handler ran."""

    def __init__(self) -> None:
        self.executed: list[str] = []
        self.stated: list[str] = []

    def execute_agent(self, **kwargs):
        self.executed.append(kwargs.get("name"))

        async def _stream():
            yield b"event: done\n\n"

        return _stream()

    async def get_agent_state(self, **kwargs):
        self.stated.append(kwargs.get("name"))
        return {
            "threadId": kwargs.get("thread_id"),
            "state": {},
            "messages": [],
        }


def _make_app() -> tuple[FastAPI, _RecordingSDK]:
    sdk = _RecordingSDK()
    app = FastAPI()
    add_fastapi_endpoint(app, sdk, prefix="api")
    return app, sdk


async def _post(app: FastAPI, path: str) -> int:
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(path, json={"threadId": "t1"})
    return response.status_code


@pytest.mark.asyncio
async def test_agent_state_route_is_not_shadowed_by_agent_run_route():
    """POST /agent/<name>/state must reach get_agent_state, not execute_agent.

    Regression guard: the unanchored execute-agent regex used to capture the
    ``<name>`` from ``agent/<name>/state`` and dispatch to execute_agent, making
    the documented get-state route unreachable.
    """
    app, sdk = _make_app()
    status = await _post(app, "/api/agent/myagent/state")

    assert status == 200
    assert sdk.stated == ["myagent"]
    assert sdk.executed == []


@pytest.mark.asyncio
async def test_agent_run_route_still_executes_agent():
    """POST /agent/<name> (no /state suffix) must still execute the agent."""
    app, sdk = _make_app()
    status = await _post(app, "/api/agent/myagent")

    assert status == 200
    assert sdk.executed == ["myagent"]
    assert sdk.stated == []

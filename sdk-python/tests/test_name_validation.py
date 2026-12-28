"""Tests for Action/Agent name validation.

The validation regex must anchor the whole string. ``re.match`` with a trailing
``$`` matches *before* a final newline, so ``"name\\n"`` used to slip through a
check whose error message promises "alphanumeric characters, underscores, and
hyphens only". These guard tests pin the strict behaviour for both classes.
"""

import pytest

from copilotkit import Action, Agent


class _ConcreteAgent(Agent):
    def execute(self, **kwargs):
        return None

    async def get_state(self, *, thread_id):
        return {}


VALID_NAMES = ["agent", "agent-1", "agent_2", "A9", "a-b_c"]
INVALID_NAMES = [
    "",
    "agent name",
    "agent.name",
    "\nagent",
    "agent\n",
    "agent\n\n",
    "agent\r",
    "agent\t",
]


@pytest.mark.parametrize("name", VALID_NAMES)
def test_action_accepts_valid_names(name):
    assert Action(name=name, handler=lambda: None).name == name


@pytest.mark.parametrize("name", INVALID_NAMES)
def test_action_rejects_invalid_names(name):
    with pytest.raises(ValueError):
        Action(name=name, handler=lambda: None)


@pytest.mark.parametrize("name", VALID_NAMES)
def test_agent_accepts_valid_names(name):
    assert _ConcreteAgent(name=name).name == name


@pytest.mark.parametrize("name", INVALID_NAMES)
def test_agent_rejects_invalid_names(name):
    with pytest.raises(ValueError):
        _ConcreteAgent(name=name)

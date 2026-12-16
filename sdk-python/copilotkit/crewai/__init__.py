"""
CrewAI
"""

import sys

if sys.version_info < (3, 11):  # noqa: UP036 - the base SDK still supports 3.10
    raise ImportError(
        "The CopilotKit CrewAI integration needs Python 3.11 or later "
        "(3.11 to 3.13). You are using Python "
        f"{sys.version_info.major}.{sys.version_info.minor}. "
        'Upgrade Python, then run: pip install "copilotkit[crewai]"'
    )

from .crewai_agent import CrewAIAgent
from .crewai_sdk import (
    CopilotKitProperties,
    CopilotKitState,
    copilotkit_emit_state,
    copilotkit_emit_message,
    copilotkit_emit_tool_call,
    copilotkit_stream,
    copilotkit_exit,
    copilotkit_predict_state,
)
from .copilotkit_integration import (
    CopilotKitFlow,
    CopilotKitToolCallEvent,
    register_tool_call_listener,
    tool_calls_log,
    create_tool_proxy,
    FlowInputState,
    CopilotKitStateUpdateEvent,
    emit_copilotkit_state_update_event,
)

__all__ = [
    "CrewAIAgent",
    "CopilotKitProperties",
    "CopilotKitState",
    "copilotkit_emit_state",
    "copilotkit_emit_message",
    "copilotkit_emit_tool_call",
    "copilotkit_stream",
    "copilotkit_exit",
    "copilotkit_predict_state",
    "CopilotKitFlow",
    "CopilotKitToolCallEvent",
    "register_tool_call_listener",
    "tool_calls_log",
    "create_tool_proxy",
    "FlowInputState",
    "CopilotKitStateUpdateEvent",
    "emit_copilotkit_state_update_event",
]

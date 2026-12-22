"""The agent of the `/a2ui-client` and `/a2ui-renderer` pages.

`/a2ui-client` renders A2UI with `@copilotkit/a2ui` and sends the A2UI
instructions (the fence format and the basic catalog's components) as
context, so this agent only needs to follow its App Context.

`/a2ui-renderer` sets `generativeUI.renderer`, so the runtime sends the
`render_ui` tool with the run. `AGUIToolset` declares that tool to the model.
"""

from ag_ui_adk import CONTEXT_STATE_KEY, ADKAgent, AGUIToolset
from google.adk.agents import Agent
from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.sessions import InMemorySessionService

from .agent import DEFAULT_MODEL

SYSTEM_PROMPT = "You are a helpful assistant. Answer with the user interfaces your App Context describes."


def instruction(context: ReadonlyContext) -> str:
    entries = context.state.get(CONTEXT_STATE_KEY) or []
    app_context = "\n\n".join(f"{e['description']}:\n{e['value']}" for e in entries)
    return f"{SYSTEM_PROMPT}\n\nApp Context:\n{app_context}"


def create_basic_ui_agent() -> ADKAgent:
    return ADKAgent(
        adk_agent=Agent(
            name="a2ui_basic",
            model=DEFAULT_MODEL,
            instruction=instruction,
            tools=[AGUIToolset()],
        ),
        app_name="a2ui_basic",
        user_id="a2ui-client",
        session_service=InMemorySessionService(),
        use_thread_id_as_session_id=True,
    )

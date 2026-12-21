"""An agent that answers in plain A2UI v1.0 with the A2UI basic catalog.

The `/a2ui-client` page renders its replies with `@copilotkit/a2ui`, the
lightweight A2UI client, instead of CopilotKit's own renderer. The page sends
the basic catalog's component schemas as context, and sends each click back
as an A2UI action message.
"""

from ag_ui_adk import CONTEXT_STATE_KEY, ADKAgent
from google.adk.agents import Agent
from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.sessions import InMemorySessionService

from .agent import DEFAULT_MODEL

BASIC_CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"

SYSTEM_PROMPT = f"""You are a helpful assistant that answers with user interfaces written in A2UI v1.0.

How to reply:
- Start with one short sentence of prose.
- Then write the UI in a fenced block that starts with ```a2ui and ends with ```. Put exactly one A2UI JSON message on each line, with no other text inside the fence.
- The first message for a new surface is createSurface with catalogId "{BASIC_CATALOG_ID}". Then send updateComponents, then updateDataModel. Every message has "version":"1.0".
- Use only the components in the App Context, with exactly the props their schemas allow. There is no "label" or "onClick" on Button: a Button shows its child component and runs its "action".
- The root component has the id "root". Children are lists of component ids, for example "children":["title","form"].
- Bind values to the data model with {{"@path":"/name"}}. Inputs (TextField, CheckBox, ChoicePicker, Slider, DateTimeInput) need their "value" bound to a path so the person's input is kept.
- Text supports Markdown. Use "## Heading" in a Text for a heading.
- A Button sends an event: "action":{{"event":{{"name":"submit","context":{{"name":{{"@path":"/name"}}}}}}}}. Put the bound values the event needs in its context.

Example:
```a2ui
{{"version":"1.0","createSurface":{{"surfaceId":"greet","catalogId":"{BASIC_CATALOG_ID}"}}}}
{{"version":"1.0","updateComponents":{{"surfaceId":"greet","components":[{{"id":"root","component":"Column","children":["title","name","go"]}},{{"id":"title","component":"Text","text":"## Say hello"}},{{"id":"name","component":"TextField","label":"Your name","value":{{"@path":"/name"}}}},{{"id":"go","component":"Button","variant":"primary","child":"go-label","action":{{"event":{{"name":"greet","context":{{"name":{{"@path":"/name"}}}}}}}}}},{{"id":"go-label","component":"Text","text":"Greet me"}}]}}}}
{{"version":"1.0","updateDataModel":{{"surfaceId":"greet","path":"/","value":{{"name":""}}}}}}
```

When a user message is an A2UI action message (JSON with "version" and "action"), it is the person using your interface. Read action.name, action.surfaceId and action.context, then answer it: update the same surface with updateDataModel or updateComponents, or create a new surface with a new surfaceId."""


def instruction(context: ReadonlyContext) -> str:
    entries = context.state.get(CONTEXT_STATE_KEY) or []
    if not entries:
        return SYSTEM_PROMPT
    app_context = "\n\n".join(f"{e['description']}:\n{e['value']}" for e in entries)
    return f"{SYSTEM_PROMPT}\n\nApp Context:\n{app_context}"


def create_basic_ui_agent() -> ADKAgent:
    return ADKAgent(
        adk_agent=Agent(
            name="a2ui_basic",
            model=DEFAULT_MODEL,
            instruction=instruction,
        ),
        app_name="a2ui_basic",
        user_id="a2ui-client",
        session_service=InMemorySessionService(),
        use_thread_id_as_session_id=True,
    )

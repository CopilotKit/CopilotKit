"""
CopilotKit Middleware for LangGraph agents.

Works with any agent (prebuilt or custom).

Example:
    from langgraph.prebuilt import create_agent
    from copilotkit import CopilotKitMiddleware
    from langchain_openai import ChatOpenAI

    agent = create_agent(
        model=ChatOpenAI(model="gpt-6-luna", reasoning_effort="none"),
        tools=[backend_tool],
        middleware=[CopilotKitMiddleware()],
    )
"""

import json
import re
from collections import defaultdict
from collections.abc import Awaitable, Callable, Iterable
from copy import copy, deepcopy
from typing import Any, ClassVar
from uuid import uuid4

from langchain.agents.middleware import (
    AgentMiddleware,
    AgentState,
    ModelRequest,
    ModelResponse,
)
from langchain_core.messages import AIMessage, SystemMessage, ToolMessage
from langgraph.runtime import Runtime
from langgraph.types import interrupt

from .header_propagation import install_httpx_hook, set_forwarded_headers
from .langgraph import CopilotKitProperties

# Optional dependency: the A2UI subagent-tool factory ships in ag-ui-langgraph.
# Guarded so an older/skewed version without the factory degrades to
# "no auto-A2UI" instead of breaking the whole middleware import.
try:  # pragma: no cover - exercised indirectly via the a2ui injection path
    from ag_ui_langgraph import A2UIToolParams, get_a2ui_tools
except Exception:  # noqa: BLE001 - any import failure means the feature is off
    get_a2ui_tools = None
    A2UIToolParams = None

# Track which httpx clients already have the header-propagation hook installed
# (by object id) so we never double-install on repeated model calls.
_hooked_clients: set[int] = set()

# ---------------------------------------------------------------------------
# Auto-A2UI: bridge the inferred model from the model-call hook to the
# tool-call hook
# ---------------------------------------------------------------------------
# The generate_a2ui tool drives a structured-output subagent and so needs a
# chat model. We "infer" that model from ``request.model`` in
# ``wrap_model_call`` (the only hook that exposes the bound model) and reuse it.
# But the tool actually *executes* later in ``wrap_tool_call``, whose request
# does NOT carry the model. ContextVars do not reliably survive LangGraph node
# boundaries, so we bridge the built tool across nodes via a module-level map
# keyed by the run's thread id.
_a2ui_tools_by_thread: dict[str, Any] = {}

# Fallback key for runs without a thread id (e.g. an in-memory invoke with no
# checkpointer). Collisions across concurrent context-less runs are an
# acceptable edge — the deployed path always carries a thread id.
_DEFAULT_THREAD_KEY = "__copilotkit_a2ui_default__"
_FRONTEND_TOOL_RESULT_CONTENT = json.dumps({"status": "forwarded_to_frontend"})

# ``reason`` on each frontend-tool interrupt, surfaced as AG-UI
# ``Interrupt.reason``. "tool_call" is what CopilotKit's runtime uses for a tool
# call awaiting its result, and what ``useInterrupt`` pairs with ``toolCallId``.
_FE_TOOL_INTERRUPT_REASON = "tool_call"

# What the AG-UI adapter hands ``interrupt()`` for a cancelled resume entry.
# Only ag-ui-langgraph >= 0.0.43 has ``resume[]`` entries (and this sentinel);
# older versions never send a cancelled entry, so there is nothing to match.
try:
    from ag_ui_langgraph.interrupts import (
        DEFAULT_RESUME_SENTINEL_CANCELLED as _AGUI_CANCELLED_KEY,
    )
except ImportError:  # ag-ui-langgraph < 0.0.43
    _AGUI_CANCELLED_KEY = None


def _current_thread_id() -> "str | None":
    """Best-effort read of the active run's thread id from the LangGraph config.

    Returns ``None`` outside a runnable context (e.g. unit tests); callers then
    fall back to ``_DEFAULT_THREAD_KEY``.
    """
    try:
        from langgraph.config import get_config

        cfg = get_config() or {}
        return (cfg.get("configurable") or {}).get("thread_id")
    except Exception:  # noqa: BLE001 - no active context / older langgraph
        return None


def _extract_forwarded_headers_from_config() -> None:
    """Extract raw ``x-*`` headers from the current LangGraph RunnableConfig and
    push them into the header-propagation ContextVar so the httpx hook can
    forward them on outgoing LLM requests.

    When an agent runs inside **langgraph-api** with
    ``LANGGRAPH_HTTP={"configurable_headers":{"include":["x-*"]}}``,
    the server copies inbound HTTP ``x-*`` headers into
    ``config["configurable"]`` as individual keys (e.g.
    ``configurable["x-aimock-context"] = "value"``).  This function reads those
    keys and calls :func:`set_forwarded_headers` so they propagate to the
    underlying LLM provider SDK via the httpx event hook.

    Precedence: the wrapper dict ``copilotkit_forwarded_headers`` (if present)
    takes priority over raw ``x-*`` keys.  Raw keys are only used when the
    wrapper dict is absent or does not contain a given header.

    Safe to call outside a runnable context (e.g. in unit tests) — silently
    returns without doing anything if ``get_config()`` raises.
    """
    try:
        from langgraph.config import (
            get_config,
        )  # local import to avoid hard dep at module level

        config = get_config()
    except ImportError:
        return
    except RuntimeError:
        # No active runnable context — clear the ContextVar so stale headers
        # from a prior request in the same async context do not leak through.
        set_forwarded_headers({})
        return

    try:
        headers: dict[str, str] = {}

        # Sources to scan: config["context"] (LangGraph >=0.6.0) and
        # config["configurable"] (all versions).
        context = config.get("context") or {}
        configurable = config.get("configurable") or {}

        # 1) Wrapper-dict path (highest priority): these are headers that
        #    CopilotKit explicitly bundled under a known key.  Process context
        #    first with first-write-wins so context takes precedence over
        #    configurable (LangGraph >=0.6.0 introduced context as the newer
        #    preferred mechanism).
        for src in (context, configurable):
            if not isinstance(src, dict):
                continue
            wrapper = src.get("copilotkit_forwarded_headers")
            if isinstance(wrapper, dict):
                for k, v in wrapper.items():
                    lk = k.lower() if isinstance(k, str) else k
                    if isinstance(k, str) and isinstance(v, str) and lk not in headers:
                        headers[lk] = v

        # 2) Raw x-* keys directly on context and configurable.  These appear
        #    when langgraph-api's configurable_headers mechanism forwards inbound
        #    HTTP headers as individual configurable entries.
        for src in (context, configurable):
            if not isinstance(src, dict):
                continue
            for k, v in src.items():
                if (
                    isinstance(k, str)
                    and k.lower().startswith("x-")
                    and isinstance(v, str)
                ):
                    # Don't overwrite wrapper-dict values (wrapper > raw).
                    # Lowercase at insertion so precedence checks are
                    # deterministic regardless of source casing.
                    lk = k.lower()
                    if lk not in headers:
                        headers[lk] = v

        # Always set the ContextVar — even with an empty dict — so stale
        # headers from previous calls in the same async context do not leak
        # into this one.
        set_forwarded_headers(headers)
    except Exception as e:  # noqa: BLE001 - best-effort headers; logged and cleared below
        # Header forwarding is best-effort.  Never block the LLM call.
        # Clear the ContextVar so stale headers from a prior request do not
        # leak through on failure.
        set_forwarded_headers({})
        import logging

        logging.getLogger(__name__).debug(
            "Header forwarding extraction failed; continuing without forwarded headers: %s",
            e,
        )


def _ensure_httpx_hook(model: Any) -> None:
    """Install the header-propagation httpx hook on a LangChain chat model's
    underlying HTTP client(s), if present.  No-op for models that don't expose
    an httpx transport (e.g. non-OpenAI/Anthropic providers).
    """
    for attr in ("client", "async_client"):
        client = getattr(model, attr, None)
        if client is None:
            continue
        cid = id(client)
        if cid not in _hooked_clients:
            install_httpx_hook(client)
            _hooked_clients.add(cid)


class StateSchema(AgentState):
    copilotkit: CopilotKitProperties


StateSchema.__annotations__["ag-ui"] = CopilotKitProperties


# Internal/framework keys that should never be surfaced to the LLM as
# user-facing state. These are either reducer-managed message buckets,
# CopilotKit/AG-UI plumbing, or graph-internal scaffolding.
_RESERVED_STATE_KEYS = frozenset(
    {
        "messages",
        "copilotkit",
        # Transport-layer plumbing: forwarded request headers conveyed via a
        # separate ContextVar to the httpx hook. MUST never be rendered into
        # the LLM prompt — neither via App Context nor via expose_state.
        "copilotkit_forwarded_headers",
        "ag-ui",
        "tools",
        "structured_response",
        "thread_id",
        "remaining_steps",
    }
)


class CopilotKitMiddleware(AgentMiddleware[StateSchema, Any]):
    """CopilotKit Middleware for LangGraph agents.

    Handles frontend tool injection, interception for CopilotKit, and
    automatic exposure of agent state to the LLM so values written via
    ``agent.setState`` on the frontend (or via ``Command(update=...)`` in a
    tool) are visible in the next model call without needing a custom
    ``get_state`` tool.

    Args:
        expose_state: Controls how user-defined state keys are surfaced into
            ``request.system_message`` on every model call. Off by default
            to avoid leaking arbitrary state into prompts; opt in explicitly.

            - ``False`` (default) — never surface state.
            - ``True`` — every state key that is not in the reserved
              internal set and does not start with an underscore is
              JSON-serialized into a "Current agent state:" note appended
              to the system message.
            - ``list``/``tuple``/``set[str]`` — only surface the named keys.
              Use this when you want explicit control over what the LLM
              sees (e.g. ``["liked", "todos"]``).
        a2ui_params: Optional host overrides for the auto-injected
            ``generate_a2ui`` tool, forwarded to ``get_a2ui_tools`` when A2UI
            injection fires. An ``A2UIToolParams``-shaped dict: ``guidelines``
            (``generation_guidelines`` / ``design_guidelines`` /
            ``composition_guide``), ``default_catalog_id``,
            ``default_surface_id``, ``tool_name``, ``recovery``, etc. Lets a
            host steer the subagent (e.g. override the default design
            guidelines to favor a repeating-card layout) on the auto-inject
            path, which otherwise only ever uses the toolkit defaults.

            The middleware always injects ``model`` from the bound request
            model (the host cannot supply the live, header-hooked model), and
            folds the registered catalog id + component schema into the params
            unless the host already set them — so host values win.
        interrupt_frontend_tools: Experimental. Await frontend tool results in
            the same turn via LangGraph's ``interrupt()``, instead of the default
            strip-and-restore that only delivers them on the next run.

            Requires a client that resumes each call by interrupt id. Today's
            React client does not: it still runs the frontend handler, and its
            follow-up run fails on the pending interrupt. Requires Python 3.11+
            when the graph runs async.

            Each call pauses on its own ``interrupt()`` in the tool node, with
            ``{"reason": "tool_call", "toolCallId", "name", "args"}`` as the
            value. The resume value for that interrupt becomes the call's
            ``ToolMessage``. Parallel calls pause in parallel, so resuming more
            than one needs ids — send ``RunAgentInput.resume[]`` through
            ``LangGraphAGUIAgent`` with ``emit_interrupt_outcome=True``
            (ag-ui-langgraph >= 0.0.43). The legacy
            ``forwardedProps.command.resume`` carries no id, so it can only
            answer a lone pending call.
    """

    state_schema = StateSchema
    tools: ClassVar[list] = []

    def __init__(
        self,
        *,
        expose_state: bool | Iterable[str] = False,
        a2ui_params: "A2UIToolParams | None" = None,
        interrupt_frontend_tools: bool = False,
    ):
        super().__init__()
        if isinstance(expose_state, bool):
            self._expose_state: bool | frozenset[str] = expose_state
        else:
            self._expose_state = frozenset(expose_state)
        # Host-supplied A2UI tool overrides (guidelines, catalog id, tool name,
        # recovery, ...). Copied so later mutation of the caller's dict can't
        # bleed into the middleware. ``model`` + the registered catalog are
        # layered in at build time; everything here is host-owned and wins.
        self._a2ui_params: dict = dict(a2ui_params or {})
        self._interrupt_frontend_tools = interrupt_frontend_tools

    @property
    def name(self) -> str:
        return "CopilotKitMiddleware"

    @staticmethod
    def _merge_properties(base: Any, override: Any) -> Any:
        """Merge dictionaries recursively; all other values are atomic leaves.

        Lists (including context entries) are replaced, never concatenated or
        paired by position. Serialized JSON remains a string, not an implicit
        mapping. Empty/false/null leaves are deliberate overrides. Copies keep
        consumers from mutating state, runtime context or config carriers.
        """
        if isinstance(base, dict) and isinstance(override, dict):
            result = deepcopy(base)
            for key, value in override.items():
                result[key] = (
                    CopilotKitMiddleware._merge_properties(base[key], value)
                    if key in base
                    else deepcopy(value)
                )
            return result
        return deepcopy(override)

    @staticmethod
    def _properties_from_carrier(carrier: Any, namespace: str) -> dict:
        if not isinstance(carrier, dict):
            return {}
        nested = carrier.get(namespace)
        if isinstance(nested, dict) and nested:
            return nested
        # Legacy unnamespaced CopilotKit runtime/config carriers only. Never
        # expose an arbitrary runtime context (tenant ids, headers, etc.).
        if namespace == "copilotkit" and any(
            key in carrier for key in ("actions", "context")
        ):
            return carrier
        return {}

    @staticmethod
    def _get_copilotkit_context(
        state: dict,
        runtime_context: Any = None,
    ) -> dict:
        """Resolve each namespace's carrier, then merge CopilotKit over AG-UI.

        Carrier precedence remains state > runtime > config.context >
        config.configurable. An empty namespace is absent; a namespace with an
        explicit empty/false property is present. Interception bookkeeping alone
        must not hide a subgraph's runtime/config properties.
        """
        bookkeeping = {
            "intercepted_tool_calls",
            "original_ai_message_id",
            "original_tool_calls",
            "earlier_interceptions",
        }
        resolved = {}
        carriers = [runtime_context]
        try:
            from langgraph.config import get_config

            cfg = get_config() or {}
            carriers.extend((cfg.get("context"), cfg.get("configurable")))
        except (ImportError, RuntimeError):
            # No runnable context (e.g. direct middleware calls).
            pass
        for namespace in ("ag-ui", "copilotkit"):
            properties = state.get(namespace)
            if not isinstance(properties, dict):
                properties = {}
            if not properties.keys() - bookkeeping:
                for carrier in carriers:
                    candidate = CopilotKitMiddleware._properties_from_carrier(
                        carrier, namespace
                    )
                    if candidate.keys() - bookkeeping:
                        properties = candidate
                        break
            resolved[namespace] = properties
        return CopilotKitMiddleware._merge_properties(
            resolved["ag-ui"], resolved["copilotkit"]
        )

    # ------------------------------------------------------------------
    # State-to-prompt surfacing
    # ------------------------------------------------------------------

    def _build_state_note(self, state: dict) -> str | None:
        """Serialize a snapshot of user state into a system-prompt note.

        Returns ``None`` when nothing should be appended (feature disabled
        or no non-empty user keys present).
        """
        if self._expose_state is False:
            return None
        if isinstance(self._expose_state, frozenset):
            # Allowlist branch: honor user intent for other reserved keys
            # (e.g. ``thread_id``) so the override test in this suite still
            # passes, but hard-exclude ``copilotkit_forwarded_headers`` —
            # rendering it would leak the raw forwarded request headers into
            # the LLM prompt, which is what the reserved-keys comment above
            # promises will never happen "via App Context nor via expose_state".
            keys: list[str] = [
                k
                for k in self._expose_state
                if k in state and k != "copilotkit_forwarded_headers"
            ]
        else:
            keys = [
                k
                for k in state
                if k not in _RESERVED_STATE_KEYS and not str(k).startswith("_")
            ]

        snapshot: dict[str, Any] = {}
        for k in keys:
            v = state.get(k)
            # Skip empty / no-op values to keep the note tight.
            if v in (None, "", [], {}):
                continue
            snapshot[k] = v

        if not snapshot:
            return None

        try:
            body = json.dumps(snapshot, default=str, ensure_ascii=False, indent=2)
        except (TypeError, ValueError):
            body = str(snapshot)
        return f"Current agent state:\n{body}"

    @staticmethod
    def _append_system_note(request: ModelRequest, note: str) -> ModelRequest:
        """Return ``request`` with ``note`` after its system message.

        A system message whose content is a list of content blocks (other
        middleware write it that way, e.g. to put ``cache_control`` on a block)
        keeps its blocks, and the note is added as a text block of its own:
        ``str()`` of the list would send the model the list's Python repr.
        """
        existing = request.system_message
        if existing is None:
            return request.override(system_message=SystemMessage(content=note))
        if isinstance(existing.content, str):
            content: str | list[str | dict] = f"{existing.content}\n\n{note}"
        else:
            content = [*existing.content, {"type": "text", "text": f"\n\n{note}"}]
        return request.override(system_message=SystemMessage(content=content))

    def _apply_state_note(self, request: ModelRequest) -> ModelRequest:
        note = self._build_state_note(request.state or {})
        if not note:
            return request
        return self._append_system_note(request, note)

    def _build_app_context_note(
        self,
        state: dict[str, Any],
        runtime_context: Any = None,
    ) -> str | None:
        # Only render explicitly structured AG-UI/CopilotKit context
        # (from state or namespaced runtime/config carriers, resolved via
        # ``_get_copilotkit_context``). Never fall back to dumping the raw
        # ``runtime_context`` dict: with ag-ui-langgraph>=0.0.42 the LangGraph
        # runtime context carries ``config["configurable"]`` (thread_id,
        # tenant/user ids, ...), which must not reach the model-visible
        # system prompt. See #7077.
        copilotkit_state = self._get_copilotkit_context(state, runtime_context)
        app_context = copilotkit_state.get("context")

        if isinstance(app_context, dict):
            app_context = {
                k: v
                for k, v in app_context.items()
                if k != "copilotkit_forwarded_headers"
            }

        if not app_context:
            return None
        if isinstance(app_context, str) and app_context.strip() == "":
            return None
        if isinstance(app_context, dict) and len(app_context) == 0:
            return None

        if isinstance(app_context, str):
            context_content = app_context
        else:
            if hasattr(app_context, "model_dump"):
                app_context = app_context.model_dump()
            elif isinstance(app_context, list):
                app_context = [
                    item.model_dump() if hasattr(item, "model_dump") else item
                    for item in app_context
                ]
            context_content = json.dumps(app_context, indent=2)

        return f"App Context:\n{context_content}"

    def _apply_app_context_note(self, request: ModelRequest) -> ModelRequest:
        note = self._build_app_context_note(
            request.state or {},
            getattr(request.runtime, "context", None),
        )
        if not note:
            return request
        return self._append_system_note(request, note)

    # ------------------------------------------------------------------
    # Auto-A2UI tool injection
    # ------------------------------------------------------------------

    @staticmethod
    def _decode_catalog_value(value: Any) -> Any:
        """Decode JSON only at the catalog/toolkit boundary, never while merging."""
        if isinstance(value, str):
            try:
                return json.loads(value)
            except ValueError:
                pass  # Plain-text catalog descriptions are also supported.
        return value

    @staticmethod
    def _resolve_a2ui_catalog(
        state: dict, runtime_context: Any = None
    ) -> "tuple[str | None, str | None] | None":
        """Find the frontend-registered A2UI catalog wherever it was passed.

        Returns ``(component_schema, catalog_id)`` when a catalog is present,
        else ``None`` (so the tool is never advertised when the client can't
        render A2UI). Two delivery paths are supported, because the catalog
        lands in different places depending on how the agent is served:

        - **AG-UI native endpoint** → ``state["ag-ui"]["a2ui_schema"]``, a JSON
          string ``{"catalogId": ..., "components": [...]}``.
        - **Context** → the effective ``context`` from AG-UI plus CopilotKit
          overrides: a list of entries (or its JSON serialization), with an
          entry describing the catalog id + component schemas as text.

        ``component_schema`` is the text/JSON the subagent should compose from;
        ``catalog_id`` binds generated surfaces to the frontend's catalog (so
        BYOC custom catalogs render their own components, not the basic one).
        """
        # AG-UI native path.
        properties = CopilotKitMiddleware._get_copilotkit_context(
            state, runtime_context
        )
        a2ui_schema = properties.get("a2ui_schema")
        if a2ui_schema:
            catalog_id = None
            try:
                parsed = (
                    json.loads(a2ui_schema)
                    if isinstance(a2ui_schema, str)
                    else a2ui_schema
                )
                if isinstance(parsed, dict):
                    catalog_id = parsed.get("catalogId")
            except (TypeError, ValueError):
                pass
            # Native path: the toolkit reads ``a2ui_schema`` from state itself,
            # so no composition_guide is needed — just surface the catalog id.
            return None, catalog_id

        # CopilotKit runtime-proxy path: the catalog arrives as a context entry.
        context = CopilotKitMiddleware._decode_catalog_value(properties.get("context"))
        for entry in context if isinstance(context, list) else []:
            if hasattr(entry, "model_dump"):
                entry = entry.model_dump()
            if not isinstance(entry, dict):
                continue
            description = entry.get("description") or ""
            value = CopilotKitMiddleware._decode_catalog_value(entry.get("value"))
            if (
                not isinstance(description, str)
                or "A2UI catalog" not in description
                or not isinstance(value, str)
                or not value
            ):
                continue
            # The value lists catalogs as "- <catalogId>" lines; the first is
            # the custom catalog the client registered.
            match = re.search(r"(?m)^\s*-\s+(\S+)", value)
            catalog_id = match.group(1) if match else None
            return value, catalog_id

        return None

    @staticmethod
    def _a2ui_inject_decision(
        state: dict, runtime_context: Any = None
    ) -> "bool | str | None":
        """Return the A2UI ``injectA2UITool`` decision, or ``None``.

        The ``@ag-ui/a2ui-middleware`` forwards its ``injectA2UITool`` setting on
        ``forwardedProps``, which ``ag-ui-langgraph`` surfaces into agent state at
        ``state["ag-ui"]["inject_a2ui_tool"]`` — present only when the host turned
        the runtime A2UI tool on (truthy or a custom tool-name string). ``None``
        means no signal at all (off, or no A2UI middleware in the pipeline), in
        which case we do not auto-inject.
        """
        return CopilotKitMiddleware._get_copilotkit_context(state, runtime_context).get(
            "inject_a2ui_tool"
        )

    def _maybe_build_a2ui_tool(self, request: ModelRequest) -> Any | None:
        """Build a ``generate_a2ui`` tool bound to the agent's own model when
        A2UI tool injection is turned on for this run.

        Gating, in order:

        1. **Opt-in.** Only inject when the A2UI ``injectA2UITool`` flag is
           truthy (forwarded by ``@ag-ui/a2ui-middleware`` and surfaced at
           ``state["ag-ui"]["inject_a2ui_tool"]``). No flag → no injection. This
           is the whole contract: "no injectA2UITool, no A2UI tool injection."
        2. **No double-inject.** If the agent already exposes a tool with the
           same name (e.g. a backend-defined ``generate_a2ui``), don't inject —
           the host owns it, and a duplicate would show the model two tools with
           one name.

        The model is inferred from ``request.model`` (the bound agent model); the
        component schema and catalog id come from the registered catalog (when
        present) so the subagent composes the right components and surfaces bind
        to the frontend's catalog — otherwise the toolkit's basic catalog is
        used. The built tool is stashed for the tool-call hook to execute.
        Returns the tool or ``None`` when A2UI is not applicable.
        """
        if get_a2ui_tools is None:
            return None
        state = request.state or {}

        # (1) Opt-in: only inject when the host turned the A2UI tool on.
        runtime_context = getattr(request.runtime, "context", None)
        if not self._a2ui_inject_decision(state, runtime_context):
            return None

        # Bind to the frontend's catalog when one was registered (optional).
        resolved = self._resolve_a2ui_catalog(state, runtime_context)
        component_schema, catalog_id = resolved if resolved else (None, None)

        # Shared A2UIToolParams: a single params object owned by the toolkit.
        # Start from the host overrides (guidelines / catalog id / tool name /
        # recovery) so a host can steer the subagent, then layer in only what
        # the host cannot know — the bound model, and the registered catalog id
        # + component schema — without clobbering any host-set value.
        params: A2UIToolParams = dict(self._a2ui_params)
        params["model"] = request.model
        if catalog_id and "default_catalog_id" not in params:
            params["default_catalog_id"] = catalog_id
        # Feed the registered component schema to the subagent so it composes
        # only catalog components (the toolkit appends this to its prompt).
        # Merge into any host ``guidelines`` bag; a host-set composition_guide
        # wins, and host generation/design overrides are preserved.
        if component_schema:
            guidelines = dict(params.get("guidelines") or {})
            guidelines.setdefault("composition_guide", component_schema)
            params["guidelines"] = guidelines

        tool = get_a2ui_tools(params)

        # (2) Don't double-inject if the agent already defines this tool.
        existing_names = {getattr(t, "name", None) for t in (request.tools or [])}
        if tool.name in existing_names:
            return None

        _a2ui_tools_by_thread[_current_thread_id() or _DEFAULT_THREAD_KEY] = tool
        return tool

    # Inject frontend + A2UI tools and surface user state before model call
    def wrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], ModelResponse],
    ) -> ModelResponse:
        _extract_forwarded_headers_from_config()
        _ensure_httpx_hook(request.model)
        request = request.override(messages=list(request.messages))
        for interception in self._list_interceptions(request.state.get("copilotkit")):
            self._restore_intercepted_tool_call_history(request.messages, interception)
        self._fix_messages_for_bedrock(request.messages)
        request = self._apply_state_note(request)
        request = self._apply_app_context_note(request)

        a2ui_tool = self._maybe_build_a2ui_tool(request)
        frontend_tools = (
            self._get_copilotkit_context(
                request.state or {},
                getattr(request.runtime, "context", None),
            ).get("actions")
            or []
        )
        if a2ui_tool is not None:
            # Our generate_a2ui replaces the runtime's render tool — don't
            # advertise both. Drop the render tool the A2UI middleware injected.
            decision = self._a2ui_inject_decision(
                request.state or {}, getattr(request.runtime, "context", None)
            )
            drop = decision if isinstance(decision, str) else "render_a2ui"
            frontend_tools = [
                t
                for t in frontend_tools
                if ((t.get("function") or {}).get("name") or t.get("name")) != drop
            ]

        if not frontend_tools and a2ui_tool is None:
            return handler(request)

        extra_tools = [a2ui_tool] if a2ui_tool is not None else []
        merged_tools = [*request.tools, *extra_tools, *frontend_tools]

        return handler(request.override(tools=merged_tools))

    @staticmethod
    def _fix_messages_for_bedrock(messages: list) -> list:
        """Fix messages loaded from checkpoint before sending to Bedrock.

        Handles four issues caused by CopilotKit's after_agent restoring
        frontend tool_calls to the checkpoint:
        1. Strip unanswered tool_calls (no matching ToolMessage) — Bedrock
           rejects toolUse without a corresponding toolResult.
        2. Sync msg.content tool_use blocks with msg.tool_calls.
        3. Fix tool_use content blocks with string input (must be dict).
        4. Deduplicate ToolMessages by tool_call_id — patch_orphan_tool_calls
           injects a placeholder with a new random ID on every checkpoint load;
           when the real result is later appended alongside it, Bedrock rejects
           the duplicate toolResult IDs. We keep the real result (non-interrupted)
           over the placeholder, falling back to the last occurrence if both look
           real.

        Content-block syncing covers both provider shapes: Anthropic `tool_use`
        blocks (keyed on block["id"]) and OpenAI Responses `function_call`
        blocks (keyed on block["call_id"]; block["id"] on those is the item id,
        not the call id). Orphaned `function_call` blocks make langchain-openai
        re-emit them as Responses input items with no matching
        function_call_output, which OpenAI rejects with
        "No tool output found for function call call_...".
        """
        # 4. Deduplicate ToolMessages by tool_call_id before all other processing.
        #    patch_orphan_tool_calls adds "…was interrupted before completion."
        #    placeholders with fresh random IDs on every checkpoint load. The real
        #    result comes in as a separate message with a different ID, so both end
        #    up in the list. Keep the real (non-interrupted) one; if multiple real
        #    ones exist, keep the last.
        _INTERRUPTED_PAT = re.compile(
            r"^Tool call '.+' with id '.+' was interrupted before completion\.$"
        )
        # Group ToolMessages by tool_call_id, preserving position
        tc_groups: dict[str, list] = {}
        for i, msg in enumerate(messages):
            if isinstance(msg, ToolMessage):
                tc_id = getattr(msg, "tool_call_id", None)
                if tc_id:
                    tc_groups.setdefault(tc_id, []).append(i)

        drop_indices: set = set()
        for tc_id, indices in tc_groups.items():
            if len(indices) <= 1:
                continue
            # Separate interrupted placeholders from real results
            real_indices = [
                i
                for i in indices
                if not (
                    isinstance(messages[i].content, str)
                    and _INTERRUPTED_PAT.match(messages[i].content)
                )
            ]
            interrupted_indices = [i for i in indices if i not in real_indices]
            if real_indices and interrupted_indices:
                # Replace the first placeholder (correct position, adjacent to AI
                # message) with the last real result (likely appended at the end).
                # This keeps the tool result in the right position for Bedrock.
                messages[interrupted_indices[0]] = messages[real_indices[-1]]
                drop_indices.update(interrupted_indices[1:])
                drop_indices.update(real_indices)  # drop all originals (we moved one)
            elif real_indices:
                # No placeholders, multiple real — keep only the last
                drop_indices.update(real_indices[:-1])
            else:
                # All interrupted — keep only the last
                drop_indices.update(interrupted_indices[:-1])

        if drop_indices:
            messages[:] = [
                msg for i, msg in enumerate(messages) if i not in drop_indices
            ]

        for idx, msg in enumerate(messages):
            if not isinstance(msg, AIMessage):
                continue

            tool_calls = getattr(msg, "tool_calls", None) or []

            # 1. Sync content with tool_calls: remove tool_use (Anthropic) and
            #    function_call (OpenAI Responses) content blocks that aren't in
            #    msg.tool_calls (e.g. stripped by after_model but content blocks
            #    left behind in checkpoint).
            def _orphan_tool_block(block, tc_ids):
                if not isinstance(block, dict):
                    return False
                btype = block.get("type")
                if btype == "tool_use":
                    return block.get("id") not in tc_ids
                if btype == "function_call":
                    return block.get("call_id") not in tc_ids
                return False

            if tool_calls and isinstance(msg.content, list):
                tc_ids = {tc.get("id") for tc in tool_calls}
                msg.content = [
                    block
                    for block in msg.content
                    if not _orphan_tool_block(block, tc_ids)
                ]
            elif not tool_calls and isinstance(msg.content, list):
                # No tool_calls at all — strip ALL tool_use / function_call blocks
                msg.content = [
                    block
                    for block in msg.content
                    if not (
                        isinstance(block, dict)
                        and block.get("type") in ("tool_use", "function_call")
                    )
                ]

            if not tool_calls:
                continue

            # 2. Strip unanswered tool_calls — only consider ToolMessages that
            #    are ADJACENT (immediately following this AIMessage, before the
            #    next non-ToolMessage). A ToolMessage at the wrong position
            #    won't satisfy Bedrock's Converse API requirement that toolResult
            #    blocks appear in the user turn right after the assistant turn.
            adjacent_tc_ids: set = set()
            j = idx + 1
            while j < len(messages) and isinstance(messages[j], ToolMessage):
                tc_id = getattr(messages[j], "tool_call_id", None)
                if tc_id:
                    adjacent_tc_ids.add(tc_id)
                j += 1

            unanswered = [
                tc for tc in tool_calls if tc.get("id") not in adjacent_tc_ids
            ]
            if unanswered:
                unanswered_ids = {tc["id"] for tc in unanswered}
                msg.tool_calls = [
                    tc for tc in tool_calls if tc.get("id") in adjacent_tc_ids
                ]

                # Also strip matching content blocks (tool_use + function_call)
                if isinstance(msg.content, list):
                    msg.content = [
                        block
                        for block in msg.content
                        if not (
                            isinstance(block, dict)
                            and (
                                (
                                    block.get("type") == "tool_use"
                                    and block.get("id") in unanswered_ids
                                )
                                or (
                                    block.get("type") == "function_call"
                                    and block.get("call_id") in unanswered_ids
                                )
                            )
                        )
                    ]

            # 3. Fix string args in tool_calls
            for tc in msg.tool_calls or []:
                if isinstance(tc.get("args"), str):
                    try:
                        tc["args"] = json.loads(tc["args"])
                    except (json.JSONDecodeError, TypeError):
                        tc["args"] = {}

            # 4. Fix string input in content blocks
            if isinstance(msg.content, list):
                for block in msg.content:
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        inp = block.get("input")
                        if isinstance(inp, str):
                            try:
                                block["input"] = json.loads(inp) if inp else {}
                            except (json.JSONDecodeError, TypeError):
                                block["input"] = {}
                        elif inp is None:
                            block["input"] = {}

        # 5. Remove orphan ToolMessages whose tool_call_id no longer matches
        #    any remaining tool_call in any AIMessage. These can be left over
        #    after stripping unanswered tool_calls above.
        remaining_tc_ids: set = set()
        for msg in messages:
            if isinstance(msg, AIMessage):
                for tc in getattr(msg, "tool_calls", None) or []:
                    tc_id = tc.get("id")
                    if tc_id:
                        remaining_tc_ids.add(tc_id)
        messages[:] = [
            msg
            for msg in messages
            if not isinstance(msg, ToolMessage)
            or getattr(msg, "tool_call_id", None) in remaining_tc_ids
        ]

        return messages

    @staticmethod
    def _frontend_tool_result_message(tool_call: dict[str, Any]) -> ToolMessage | None:
        tool_call_id = tool_call.get("id")
        if not tool_call_id:
            return None

        return ToolMessage(
            content=_FRONTEND_TOOL_RESULT_CONTENT,
            tool_call_id=tool_call_id,
            name=tool_call.get("name"),
            id=f"copilotkit-fe-tool-result-{tool_call_id}",
        )

    @staticmethod
    def _copy_ai_message_with_tool_calls(
        message: AIMessage,
        tool_calls: list[dict[str, Any]],
        content: str | list[str | dict] | None = None,
    ) -> AIMessage:
        update = {
            "tool_calls": tool_calls,
            "content": message.content if content is None else content,
        }
        if hasattr(message, "model_copy"):
            return message.model_copy(update=update)
        return message.copy(update=update)

    @staticmethod
    def _list_interceptions(copilotkit_state: dict[str, Any] | None) -> list[dict]:
        state = copilotkit_state or {}
        interceptions = list(state.get("earlier_interceptions") or [])
        if (
            state.get("intercepted_tool_calls")
            and state.get("original_ai_message_id") is not None
        ):
            interceptions.append(
                {
                    "intercepted_tool_calls": state["intercepted_tool_calls"],
                    "original_ai_message_id": state["original_ai_message_id"],
                    "original_tool_calls": state.get("original_tool_calls"),
                }
            )
        return interceptions

    @classmethod
    def _restore_tool_calls(cls, messages: list, interceptions: list[dict]) -> list:
        by_message_id = {
            interception["original_ai_message_id"]: interception
            for interception in interceptions
        }
        restored = []
        for message in messages:
            interception = by_message_id.get(message.id)
            if interception and isinstance(message, AIMessage):
                existing = message.tool_calls or []
                existing_keys = {
                    (call["id"], call.get("name"))
                    for call in existing
                    if call.get("id")
                }
                tool_calls = interception["original_tool_calls"] or [
                    *existing,
                    *(
                        call
                        for call in interception["intercepted_tool_calls"]
                        if (call.get("id"), call.get("name")) not in existing_keys
                    ),
                ]
                message = cls._copy_ai_message_with_tool_calls(
                    message, list(tool_calls)
                )
            restored.append(message)
        return restored

    @staticmethod
    def _intercepted_positions(
        messages: list, interceptions: list[dict]
    ) -> dict[int, list[int]]:
        intercepted = {
            interception["original_ai_message_id"]: {
                (call.get("id"), call.get("name"))
                for call in interception["intercepted_tool_calls"]
            }
            for interception in interceptions
        }
        return {
            index: [
                position
                for position, call in enumerate(message.tool_calls)
                if (call.get("id"), call.get("name")) in intercepted[message.id]
            ]
            for index, message in enumerate(messages)
            if isinstance(message, AIMessage) and message.id in intercepted
        }

    @staticmethod
    def _answered_calls(
        messages: list, intercepted: dict[int, list[int]]
    ) -> set[tuple[int, int]]:
        # calls
        calls_by_id: dict[str, list[tuple[int, int]]] = defaultdict(list)
        for issuer, message in enumerate(messages):
            if not isinstance(message, AIMessage):
                continue
            frontend = intercepted.get(issuer, [])
            backend = [i for i in range(len(message.tool_calls)) if i not in frontend]
            for position in [*backend, *frontend]:
                call_id = message.tool_calls[position].get("id")
                if call_id:
                    calls_by_id[call_id].append((issuer, position))

        # results
        anchor = -1
        named_results, unnamed_results = [], []
        for index, message in enumerate(messages):
            if not isinstance(message, ToolMessage):
                anchor = index
                continue
            earlier = [c for c in calls_by_id[message.tool_call_id] if c[0] < index]
            named = [
                (issuer, position)
                for issuer, position in earlier
                if messages[issuer].tool_calls[position].get("name") == message.name
            ]
            if named:
                named_results.append((index, anchor, named))
            else:
                unnamed_results.append((index, anchor, earlier))
        claim_order = [*reversed(named_results), *reversed(unnamed_results)]

        # claim
        answered: set[tuple[int, int]] = set()
        placed: set[int] = set()
        for adjacent in (True, False):
            for index, anchor, calls in claim_order:
                available = [
                    call
                    for call in calls
                    if call not in answered and (not adjacent or call[0] == anchor)
                ]
                if index in placed or not available:
                    continue
                newest = [call for call in available if call[0] == available[-1][0]]
                awaited = {
                    call
                    for other, _, named in named_results
                    if other not in placed and len(newest) > 1
                    for call in named
                }
                answered.add(
                    next((call for call in newest if call not in awaited), newest[0])
                )
                placed.add(index)
        return answered

    @classmethod
    def _unanswered_intercepted_calls(
        cls, messages: list, interceptions: list[dict]
    ) -> dict[int, set[int]]:
        intercepted = cls._intercepted_positions(messages, interceptions)
        answered = cls._answered_calls(messages, intercepted)
        return {
            index: {
                position for position in positions if (index, position) not in answered
            }
            for index, positions in intercepted.items()
        }

    @staticmethod
    def _update_call_blocks(
        content: str | list[str | dict],
        calls: list[dict],
        updated_calls: list[dict | None],
    ) -> str | list[str | dict]:
        if not isinstance(content, list):
            return content
        pending = [
            (call.get("id"), call.get("name"), updated)
            for call, updated in zip(calls, updated_calls)
        ]
        blocks = []
        for block in content:
            if isinstance(block, dict):
                id_key = "call_id" if "call_id" in block else "id"
                key = (block.get(id_key), block.get("name"))
                match = next((entry for entry in pending if entry[:2] == key), None)
                if match:
                    pending.remove(match)
                    call_id, _, updated = match
                    if updated is None:
                        continue
                    if updated.get("id") != call_id:
                        block = {**block, id_key: updated.get("id")}
            blocks.append(block)
        return blocks

    @classmethod
    def _rename_repeated_call_ids(
        cls, messages: list, interceptions: list[dict]
    ) -> list:
        unanswered = cls._unanswered_intercepted_calls(messages, interceptions)

        # taken-ids
        taken = {m.tool_call_id for m in messages if isinstance(m, ToolMessage)}
        for index, message in enumerate(messages):
            if isinstance(message, AIMessage):
                taken.update(
                    call.get("id")
                    for position, call in enumerate(message.tool_calls)
                    if position not in unanswered.get(index, ())
                )

        # rename
        renamed = list(messages)
        for index, positions in unanswered.items():
            calls = list(messages[index].tool_calls)
            for position in sorted(positions):
                call_id = calls[position].get("id")
                if call_id and call_id in taken:
                    calls[position] = {**calls[position], "id": str(uuid4())}
                taken.add(call_id)
            if calls != messages[index].tool_calls:
                renamed[index] = cls._copy_ai_message_with_tool_calls(
                    messages[index],
                    calls,
                    cls._update_call_blocks(
                        messages[index].content, messages[index].tool_calls, calls
                    ),
                )
        return renamed

    @staticmethod
    def _close_interceptions(
        state: StateSchema,
        messages: list,
        unrestored: list[dict] | None = None,
    ) -> dict[str, Any]:
        return {
            "messages": messages,
            "copilotkit": {
                **(state.get("copilotkit") or {}),
                "intercepted_tool_calls": None,
                "original_ai_message_id": None,
                "original_tool_calls": None,
                "earlier_interceptions": unrestored or None,
            },
        }

    @classmethod
    def _restore_intercepted_tool_call_history(
        cls,
        messages: list,
        copilotkit_state: dict[str, Any],
    ) -> bool:
        """Rehydrate intercepted FE tool calls with synthetic results.

        ``after_model`` strips FE calls so the backend ToolNode only executes
        backend calls. Once backend ToolMessages have been appended, the next
        LLM call still needs to see the full assistant turn, including the FE
        calls it already made. Synthetic ToolMessages make that restored
        request history valid for providers that require every tool call to be
        answered.
        """
        intercepted_tool_calls = copilotkit_state.get("intercepted_tool_calls")
        original_message_id = copilotkit_state.get("original_ai_message_id")
        original_tool_calls = copilotkit_state.get("original_tool_calls")

        if not intercepted_tool_calls or original_message_id is None:
            return False

        intercepted_by_id = {
            call.get("id"): call
            for call in intercepted_tool_calls
            if isinstance(call, dict) and call.get("id")
        }
        if not intercepted_by_id:
            return False

        for idx, msg in enumerate(messages):
            if not isinstance(msg, AIMessage) or msg.id != original_message_id:
                continue

            changed = False
            existing_tool_calls = list(getattr(msg, "tool_calls", None) or [])
            existing_tool_call_ids = {
                call.get("id")
                for call in existing_tool_calls
                if isinstance(call, dict) and call.get("id")
            }
            missing_tool_calls = [
                call
                for call in intercepted_tool_calls
                if (
                    isinstance(call, dict)
                    and call.get("id") not in existing_tool_call_ids
                )
            ]

            if original_tool_calls:
                full_tool_calls = list(original_tool_calls)
            else:
                full_tool_calls = [*existing_tool_calls, *missing_tool_calls]

            if missing_tool_calls or full_tool_calls != existing_tool_calls:
                messages[idx] = cls._copy_ai_message_with_tool_calls(
                    msg,
                    full_tool_calls,
                )
                changed = True

            tool_messages_end = idx + 1
            while tool_messages_end < len(messages) and isinstance(
                messages[tool_messages_end], ToolMessage
            ):
                tool_messages_end += 1

            existing_tool_messages = messages[idx + 1 : tool_messages_end]
            tool_messages_by_id: dict[str, ToolMessage] = {}
            for tool_message in existing_tool_messages:
                tool_call_id = getattr(tool_message, "tool_call_id", None)
                if tool_call_id and tool_call_id not in tool_messages_by_id:
                    tool_messages_by_id[tool_call_id] = tool_message

            ordered_tool_messages = []
            used_tool_message_ids = set()
            for tool_call in full_tool_calls:
                if not isinstance(tool_call, dict):
                    continue

                tool_call_id = tool_call.get("id")
                if not tool_call_id:
                    continue

                tool_message = tool_messages_by_id.get(tool_call_id)
                if tool_message is None and tool_call_id in intercepted_by_id:
                    tool_message = cls._frontend_tool_result_message(tool_call)
                    if tool_message is not None:
                        changed = True

                if tool_message is not None:
                    ordered_tool_messages.append(tool_message)
                    used_tool_message_ids.add(tool_call_id)

            ordered_tool_messages.extend(
                tool_message
                for tool_message in existing_tool_messages
                if getattr(tool_message, "tool_call_id", None)
                not in used_tool_message_ids
            )

            if ordered_tool_messages != existing_tool_messages:
                messages[idx + 1 : tool_messages_end] = ordered_tool_messages
                changed = True

            return changed

        return False

    async def awrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], Awaitable[ModelResponse]],
    ) -> ModelResponse:
        _extract_forwarded_headers_from_config()
        _ensure_httpx_hook(request.model)
        request = request.override(messages=list(request.messages))
        for interception in self._list_interceptions(request.state.get("copilotkit")):
            self._restore_intercepted_tool_call_history(request.messages, interception)
        self._fix_messages_for_bedrock(request.messages)
        request = self._apply_state_note(request)
        request = self._apply_app_context_note(request)

        a2ui_tool = self._maybe_build_a2ui_tool(request)
        frontend_tools = (
            self._get_copilotkit_context(
                request.state or {},
                getattr(request.runtime, "context", None),
            ).get("actions")
            or []
        )
        if a2ui_tool is not None:
            # Our generate_a2ui replaces the runtime's render tool — don't
            # advertise both. Drop the render tool the A2UI middleware injected.
            decision = self._a2ui_inject_decision(
                request.state or {}, getattr(request.runtime, "context", None)
            )
            drop = decision if isinstance(decision, str) else "render_a2ui"
            frontend_tools = [
                t
                for t in frontend_tools
                if ((t.get("function") or {}).get("name") or t.get("name")) != drop
            ]

        if not frontend_tools and a2ui_tool is None:
            return await handler(request)

        extra_tools = [a2ui_tool] if a2ui_tool is not None else []
        merged_tools = [*request.tools, *extra_tools, *frontend_tools]

        return await handler(request.override(tools=merged_tools))

    # ------------------------------------------------------------------
    # Auto-A2UI tool execution
    # ------------------------------------------------------------------
    # The generate_a2ui tool is advertised dynamically in wrap_model_call and is
    # NOT in create_agent's static tool registry, so the tool node cannot
    # execute it on its own. These hooks supply the implementation (built with
    # the inferred model) for that one tool; their presence also disables
    # create_agent's "unknown tool" guard for dynamically-advertised tools.

    def _resolve_a2ui_request(self, request: Any) -> Any:
        """Return a request overridden with the stashed A2UI tool when this
        tool call targets it, else the original request unchanged."""
        tool = _a2ui_tools_by_thread.get(_current_thread_id() or _DEFAULT_THREAD_KEY)
        if (
            tool is not None
            and getattr(request, "tool", None) is None
            and request.tool_call.get("name") == tool.name
        ):
            # The toolkit reads native a2ui_schema from runtime.state. Give it
            # the same effective properties used to build the tool, without
            # rewriting either namespace in the persisted graph state.
            properties = self._get_copilotkit_context(
                request.state, getattr(request.runtime, "context", None)
            )
            context = self._decode_catalog_value(properties.get("context"))
            properties["context"] = context if isinstance(context, list) else []
            if isinstance(properties.get("a2ui_schema"), dict):
                properties["a2ui_schema"] = json.dumps(properties["a2ui_schema"])
            state = {**request.state, "ag-ui": properties}
            runtime = copy(request.runtime)
            runtime.state = state
            return request.override(tool=tool, state=state, runtime=runtime)
        return request

    def _await_frontend_tool_call(self, request: Any) -> ToolMessage | None:
        """Interrupt mode: pause this frontend call until the client answers it.

        ``create_agent`` sends every tool call to the tool node as its own task,
        so each call gets its own interrupt, id and resume value. Returns None
        for anything that is not an unregistered frontend tool.
        """
        call = request.tool_call
        if not self._interrupt_frontend_tools or request.tool is not None:
            return None
        state = request.state if isinstance(request.state, dict) else {}
        if call.get("name") not in self._frontend_tool_names(state, request.runtime):
            return None

        # Not wrapped in try/except — interrupt() signals the pause by raising.
        answer = interrupt(
            {
                "reason": _FE_TOOL_INTERRUPT_REASON,
                "toolCallId": call["id"],
                "name": call["name"],
                "args": call.get("args") or {},
            }
        )

        status = "success"
        if isinstance(answer, dict) and answer.get(_AGUI_CANCELLED_KEY):
            answer, status = {"ok": False, "error": "cancelled"}, "error"
        return ToolMessage(
            content=answer if isinstance(answer, str) else json.dumps(answer),
            tool_call_id=call["id"],
            name=call["name"],
            status=status,
        )

    def wrap_tool_call(
        self,
        request: Any,
        handler: Callable[[Any], Any],
    ) -> Any:
        awaited = self._await_frontend_tool_call(request)
        if awaited is not None:
            return awaited
        return handler(self._resolve_a2ui_request(request))

    async def awrap_tool_call(
        self,
        request: Any,
        handler: Callable[[Any], Awaitable[Any]],
    ) -> Any:
        awaited = self._await_frontend_tool_call(request)
        if awaited is not None:
            return awaited
        return await handler(self._resolve_a2ui_request(request))

    # settle-unfinished
    def before_agent(
        self,
        state: StateSchema,
        runtime: Runtime[Any],
    ) -> dict[str, Any] | None:
        interceptions = self._list_interceptions(state.get("copilotkit"))
        if not interceptions:
            return None

        messages = self._restore_tool_calls(state.get("messages", []), interceptions)
        unanswered = self._unanswered_intercepted_calls(messages, interceptions)
        for index, positions in unanswered.items():
            calls = messages[index].tool_calls
            kept = [
                None if position in positions else call
                for position, call in enumerate(calls)
            ]
            messages[index] = self._copy_ai_message_with_tool_calls(
                messages[index],
                [call for call in kept if call is not None],
                self._update_call_blocks(messages[index].content, calls, kept),
            )
        return self._close_interceptions(state, messages)

    async def abefore_agent(
        self,
        state: StateSchema,
        runtime: Runtime[Any],
    ) -> dict[str, Any] | None:
        # Delegate to sync implementation
        return self.before_agent(state, runtime)

    @classmethod
    def _frontend_tool_names(
        cls,
        state: StateSchema,
        runtime: Runtime[Any],
    ) -> set[str]:
        """Names of the frontend tools the client forwarded for this run."""
        frontend_tools = (
            cls._get_copilotkit_context(
                state,
                getattr(runtime, "context", None),
            ).get("actions")
            or []
        )
        return {
            (t.get("function") or {}).get("name") or t.get("name")
            for t in frontend_tools
        }

    def after_model(
        self,
        state: StateSchema,
        runtime: Runtime[Any],
    ) -> dict[str, Any] | None:
        # Interrupt mode leaves the calls for the tool node (wrap_tool_call).
        if self._interrupt_frontend_tools:
            return None
        return self._strip_frontend_tool_calls(state, runtime)

    def _strip_frontend_tool_calls(
        self,
        state: StateSchema,
        runtime: Runtime[Any],
    ) -> dict[str, Any] | None:
        """Default path: park frontend calls until the next run answers them."""
        frontend_tool_names = self._frontend_tool_names(state, runtime)
        if not frontend_tool_names:
            return None

        # Find last AI message with tool calls
        messages = state.get("messages", [])
        if not messages:
            return None

        last_message = messages[-1]
        if not isinstance(last_message, AIMessage):
            return None

        tool_calls = getattr(last_message, "tool_calls", None) or []
        if not tool_calls:
            return None

        backend_tool_calls = []
        frontend_tool_calls = []

        for call in tool_calls:
            if call.get("name") in frontend_tool_names:
                frontend_tool_calls.append(call)
            else:
                backend_tool_calls.append(call)

        if not frontend_tool_calls:
            return None

        # Keep only backend calls for the ToolNode. The full assistant turn is
        # restored with synthetic FE ToolMessages before the next model call,
        # then as an orphaned FE call before the agent exits.
        updated_ai_message = self._copy_ai_message_with_tool_calls(
            last_message,
            backend_tool_calls,
        )

        return {
            "messages": [*messages[:-1], updated_ai_message],
            "copilotkit": {
                # The key has no reducer, so this update replaces it. Carry the
                # rest (context, actions) or later readers of the state lose it.
                **(state.get("copilotkit") or {}),
                "intercepted_tool_calls": frontend_tool_calls,
                "original_ai_message_id": last_message.id,
                "original_tool_calls": tool_calls,
                "earlier_interceptions": [
                    interception
                    for interception in self._list_interceptions(
                        state.get("copilotkit")
                    )
                    if interception["original_ai_message_id"] != last_message.id
                ],
            },
        }

    async def aafter_model(
        self,
        state: StateSchema,
        runtime: Runtime[Any],
    ) -> dict[str, Any] | None:
        # Delegate to sync implementation
        return self.after_model(state, runtime)

    # Restore frontend tool calls to AIMessage before agent exits
    def after_agent(
        self,
        state: StateSchema,
        runtime: Runtime[Any],
    ) -> dict[str, Any] | None:
        # Drop the bridged A2UI tool for this run — all tool calls for the turn
        # have executed by now; the next model call re-stashes if needed.
        _a2ui_tools_by_thread.pop(_current_thread_id() or _DEFAULT_THREAD_KEY, None)

        interceptions = self._list_interceptions(state.get("copilotkit"))
        if not interceptions:
            return None

        messages = state.get("messages", [])
        message_ids = {message.id for message in messages}
        unrestored = [
            interception
            for interception in interceptions
            if interception["original_ai_message_id"] not in message_ids
        ]
        restored = self._restore_tool_calls(messages, interceptions)
        return self._close_interceptions(
            state, self._rename_repeated_call_ids(restored, interceptions), unrestored
        )

    async def aafter_agent(
        self,
        state: StateSchema,
        runtime: Runtime[Any],
    ) -> dict[str, Any] | None:
        # Delegate to sync implementation
        return self.after_agent(state, runtime)

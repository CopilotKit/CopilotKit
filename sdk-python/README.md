# CopilotKit Python SDK

[![PyPI version](https://badge.fury.io/py/copilotkit.svg)](https://badge.fury.io/py/copilotkit)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

The official Python SDK for CopilotKit - build AI copilots and agents into your applications.

## Features

- 🚀 Easy integration with LangGraph and LangChain
- 🔄 Built-in support for stateful conversations
- 🛠 Extensible agent framework
- 🔌 FastAPI-ready endpoints
- 🤝 Optional CrewAI integration

## Installation

```bash
pip install copilotkit
```

With CrewAI support:

```bash
pip install "copilotkit[crewai]"
```

The CrewAI integration needs Python 3.11 to 3.13. On Python 3.10, the `crewai` extra does not install CrewAI, and `import copilotkit.crewai` raises an `ImportError`.

## Quick Start

Run this Python script to send a name to a local LangGraph agent and read its reply from the AG-UI event stream. You don't need an API key.

```python
import asyncio

from ag_ui.core import MessagesSnapshotEvent, RunAgentInput
from copilotkit import CopilotKitState, LangGraphAGUIAgent
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import START, StateGraph


def greet(state: CopilotKitState):
    name = state["messages"][-1].content
    return {"messages": [("assistant", f"Hello, {name}!")]}


graph = StateGraph(CopilotKitState)
graph.add_node("greet", greet)
graph.add_edge(START, "greet")
agent = LangGraphAGUIAgent(
    name="greeter", graph=graph.compile(checkpointer=MemorySaver())
)


async def main():
    request = RunAgentInput(
        thread_id="demo",
        run_id="1",
        messages=[{"role": "user", "id": "1", "content": "Ada"}],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )
    async for event in agent.run(request):
        if isinstance(event, MessagesSnapshotEvent) and event.messages:
            reply = event.messages[-1]
            if reply.role == "assistant":
                print(reply.content)


asyncio.run(main())
```

The script prints `Hello, Ada!`. Change `"Ada"` in the user message to try another name.

## Documentation

For detailed documentation and examples, visit [copilotkit.ai](https://copilotkit.ai)

## Contributing

We welcome contributions! Please see our [Contributing Guidelines](https://github.com/CopilotKit/CopilotKit/blob/main/CONTRIBUTING.md) for details.

## License

This project is licensed under the MIT License - see the [LICENSE](https://github.com/CopilotKit/CopilotKit/blob/main/LICENSE) file for details.

## Support

- 📚 [Documentation](https://docs.copilotkit.ai)
- 💬 [Discord Community](https://discord.gg/6dffbvGU)
- 🐛 [Issue Tracker](https://github.com/CopilotKit/CopilotKit/issues)

---

Built with ❤️ by the CopilotKit team

# CopilotKit Examples

This directory contains 71 consolidated demo repositories showcasing CopilotKit integrations, canvas apps, and showcases.

Each example is a self-contained project. To get started:

```bash
GIT_LFS_SKIP_SMUDGE=1 git clone <repo-url>
cd examples/<category>/<name>
# Follow the example's own README for setup instructions
```

> **Note:** The `v1/` and `v2/` directories at the top level predate this consolidated demo set, so they are listed separately from the tables below.
>
> `v1/` also holds the five apps linked from [copilotkit.ai/examples](https://www.copilotkit.ai/examples): [chat-with-your-data](./v1/chat-with-your-data/), [form-filling](./v1/form-filling/), [research-canvas](./v1/research-canvas/), [state-machine](./v1/state-machine/), and [travel](./v1/travel/). Those five are maintained and use the CopilotKit v2 APIs despite the folder name. They keep these paths because the public website links and their deployments point at them.

---

> [Project Manager](./canvas/mastra-pm/) is the sixth app on [copilotkit.ai/examples](https://www.copilotkit.ai/examples), and the Intelligence dashboard links to it too. It's a maintained v2 example covered by the public-example tests, and its `vercel.json` builds it from the repository root like the other deployed examples.

## Integrations (27)

Framework integration starters demonstrating CopilotKit with various agent frameworks.

| Example                                                                | Description                                                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [langgraph-python](./integrations/langgraph-python/)                   | Starter template for building AI agents using LangChain (Python) and CopilotKit      |
| [langgraph-js](./integrations/langgraph-js/)                           | Starter template for building AI agents using LangChain (JS) with Turborepo monorepo |
| [langgraph-fastapi](./integrations/langgraph-fastapi/)                 | Starter template for building AI agents using LangChain with FastAPI and Poetry      |
| [mastra](./integrations/mastra/)                                       | Starter template for building AI agents using Mastra and CopilotKit                  |
| [crewai-flows](./integrations/crewai-flows/)                           | Starter template for building AI agents using CrewAI Flows (uv-based)                |
| [llamaindex](./integrations/llamaindex/)                               | Starter template with a LlamaIndex investment analyst agent                          |
| [pydantic-ai](./integrations/pydantic-ai/)                             | Starter template with a PydanticAI investment analyst agent                          |
| [openai-agents-python](./integrations/openai-agents-python/)           | Starter template using the OpenAI Agents SDK (Python) with a proverbs agent          |
| [ms-agent-framework-python](./integrations/ms-agent-framework-python/) | CopilotKit with Microsoft Agent Framework (Python/FastAPI, AG-UI protocol)           |
| [ms-agent-framework-dotnet](./integrations/ms-agent-framework-dotnet/) | CopilotKit with Microsoft Agent Framework (.NET/C#, AG-UI protocol)                  |
| [strands-python](./integrations/strands-python/)                       | Starter template with a Strands investment analyst agent                             |
| [strands-typescript](./integrations/strands-typescript/)               | Starter template using AWS Strands (TypeScript), AG-UI, and CopilotKit               |
| [cloudflare-agents](./integrations/cloudflare-agents/)                 | Starter template using Cloudflare Agents (Workers + Durable Objects) and CopilotKit  |
| [mcp-apps](./integrations/mcp-apps/)                                   | Integration of MCP Apps with CopilotKit using Three.js                               |
| [adk](./integrations/adk/)                                             | Starter template using Google ADK with an investment analyst agent                   |
| [adk-angular](./integrations/adk-angular/)                             | Angular starter with a Node runtime and Python Google ADK agent                      |
| [antigravity](./integrations/antigravity/)                             | Starter template using Google Antigravity with an AG-UI FastAPI agent                |
| [agentcore](./integrations/agentcore/)                                 | AWS Bedrock AgentCore starter with LangGraph or Strands and generative UI            |
| [agent-spec](./integrations/agent-spec/)                               | Starter for Agent Spec with A2UI-powered frontend tool rendering                     |
| [a2a-a2ui](./integrations/a2a-a2ui/)                                   | Starter for A2UI + A2A with a restaurant finder agent (Gemini/ADK)                   |
| [agno](./integrations/agno/)                                           | Starter template using Agno with an investment analyst agent                         |
| [crewai-crews](./integrations/crewai-crews/)                           | Starter template for building AI agents using CrewAI Crews                           |
| [a2a-middleware](./integrations/a2a-middleware/)                       | Multi-agent starter with A2A Protocol and AG-UI Protocol (LangGraph + ADK)           |
| [claude-sdk-python](./integrations/claude-sdk-python/)                 | Starter template using the Claude Agent SDK (Python) and CopilotKit                  |
| [claude-sdk-typescript](./integrations/claude-sdk-typescript/)         | Starter template using the Claude Agent SDK (TypeScript) and CopilotKit              |
| [claude-managed-agents](./integrations/claude-managed-agents/)         | Beautiful Chat starter with Claude Managed Agents and Intelligence Skills            |
| [omnara](./integrations/omnara/)                                       | Beautiful Chat starter with Omnara agents and Intelligence threads                   |

## Canvas (7)

AI-powered canvas applications with visual card interfaces, real-time state sync, and HITL workflows.

| Example                                              | Description                                                                             |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [langgraph-python](./canvas/langgraph-python/)       | AG-UI canvas starter with LangGraph — interactive cards with real-time AI sync          |
| [llamaindex](./canvas/llamaindex/)                   | AG-UI canvas starter with LlamaIndex — visual cards, multi-step planning, HITL          |
| [llamaindex-composio](./canvas/llamaindex-composio/) | Hackathon starter with LlamaIndex, CopilotKit, and Composio (Google Sheets integration) |
| [pydantic-ai](./canvas/pydantic-ai/)                 | AG-UI canvas starter with PydanticAI — visual cards, planning, HITL                     |
| [mastra](./canvas/mastra/)                           | AG-UI canvas starter with Mastra — interactive cards with real-time AI sync             |
| [gemini](./canvas/gemini/)                           | Open Gemini Canvas — post generator and stack analyzer agents (Gemini + LangGraph)      |
| [mastra-pm](./canvas/mastra-pm/)                     | CopilotKit v2 + Mastra project manager — shared project state and tool UI               |

## Showcases (37)

Full-featured demo applications highlighting CopilotKit capabilities in real-world scenarios.

### Current showcases (28)

| Example                                                                 | Description                                                                                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [a2ui](./showcases/a2ui/)                                               | A2UI Playground: a research desk on Google ADK and Gemini that answers with A2UI views, plus a component catalog    |
| [a2ui-pdf-analyst](./showcases/a2ui-pdf-analyst/)                       | PDF analyst that builds fixed or dynamic A2UI surfaces from document data                                           |
| [a2ui-playground](./showcases/a2ui-playground/)                         | Chat-first A2UI 1.0 playground: watch Gemini write Express line by line, with macros, skills and evals              |
| [arcade-tools](./showcases/arcade-tools/)                               | Built-in Agent with authenticated Arcade Gmail and news tools plus inline OAuth UI                                  |
| [claude-managed-agents](./showcases/claude-managed-agents/)             | Hosted Claude Managed Agent over AG-UI with an interactive growth chart                                             |
| [daytona-runcode](./showcases/daytona-runcode/)                         | Built-in Agent that runs Python, TypeScript, and JavaScript in isolated Daytona sandboxes                           |
| [reskinnable-demo](./showcases/reskinnable-demo/)                       | Runtime-reskinnable demo — banking and airline skins over one shell, agent and all                                  |
| [presentation](./showcases/presentation/)                               | PowerPoint-like web app built with CopilotKit                                                                       |
| [deep-agents-finance-erp](./showcases/deep-agents-finance-erp/)         | Finance ERP assistant with multi-agent analysis, dashboards, and HITL approvals                                     |
| [deep-agents-job-search](./showcases/deep-agents-job-search/)           | Job application assistant — resume parsing, skill extraction, DeepAgents orchestration                              |
| [generative-ui](./showcases/generative-ui/)                             | Generative UI for agentic apps — AG-UI protocol showcase                                                            |
| [grok-generative-ui](./showcases/grok-generative-ui/)                   | grok-4.6 searches X server-side, then composes the dashboard from real components                                   |
| [research-canvas](./showcases/research-canvas/)                         | ANA (Agent Native Application) — research canvas with Tavily search and LangGraph                                   |
| [mcp-demo](./showcases/mcp-demo/)                                       | Working Memory — MCP server-client integration for project management (Linear)                                      |
| [multi-page](./showcases/multi-page/)                                   | Multi-page Remix app with CopilotKit                                                                                |
| [open-mcp-client](./showcases/open-mcp-client/)                         | MCP App builder that uses Mastra to provision E2B sandboxes                                                         |
| [oracle-agent-memory](./showcases/oracle-agent-memory/)                 | Travel concierge with Agent Spec, Oracle Agent Memory, generative UI, and HITL                                      |
| [orca](./showcases/orca/)                                               | Cisco CopilotKit demo — PR and repository analytics dashboard                                                       |
| [pydantic-ai-todos](./showcases/pydantic-ai-todos/)                     | AI-powered todo board with PydanticAI (Todo, In-Progress, Done columns)                                             |
| [adk-dashboard](./showcases/adk-dashboard/)                             | Generative canvas with Google ADK — metrics, charts, and real-time data                                             |
| [langgraph-js-support-agents](./showcases/langgraph-js-support-agents/) | Multi-agent telecom support system with intent, lookup, reply, and escalation agents                                |
| [multi-agent-canvas](./showcases/multi-agent-canvas/)                   | Open Multi-Agent Canvas — manage multiple agents (travel, research, MCP) in one chat                                |
| [enterprise-brex](./showcases/enterprise-brex/)                         | Enterprise banking demo with authorization, operations, and generative UI                                           |
| [spreadsheet](./showcases/spreadsheet/)                                 | AI-powered Excel-like spreadsheet web app                                                                           |
| [todo](./showcases/todo/)                                               | Simple todo app built with CopilotKit                                                                               |
| [strands-crm](./showcases/strands-crm/)                                 | Enterprise sales CRM — dashboard, pipeline, products, quotes, reports & agentic canvas (TypeScript Strands + AG-UI) |
| [manufact-mcp-apps](./showcases/manufact-mcp-apps/)                     | Built-in Agent rendering an MCP App built with Manufact's mcp-use SDK (inline Leaflet map)                          |
| [antigravity-a2ui-canvas](./showcases/antigravity-a2ui-canvas/)         | A Google Antigravity agent builds a live A2UI dashboard next to the chat, then edits, translates and versions it    |
| [antigravity-repo-doctor](./showcases/antigravity-repo-doctor/)         | Google Antigravity agent that fixes failing CI and proves the fix, with approval cards, a diff card and A2UI tests  |

### Retired hosted demos (8)

These legacy demos are being retired from the hosted demo catalog. Their source remains available for historical reference and local use. A source link below does not imply a maintained live deployment.

| Source                                                            | Description                                                                        |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [deep-agents](./showcases/deep-agents/)                           | Deep research assistant with planning, memory/files, and generative UI (Tavily)    |
| [generative-ui-playground](./showcases/generative-ui-playground/) | Playground for static GenUI, MCP Apps, and A2UI generative UI types                |
| [mcp-apps](./showcases/mcp-apps/)                                 | MCP Apps demo — airline booking, hotel booking, investment simulator, kanban board |
| [strands-file-analyzer](./showcases/strands-file-analyzer/)       | AI-powered document analysis with Strands Agents and Amazon Bedrock                |
| [microsoft-kanban](./showcases/microsoft-kanban/)                 | Kanban board demo with CopilotKit + Microsoft Agent Framework (.NET, AG-UI)        |
| [scene-creator](./showcases/scene-creator/)                       | Scene creator with LangGraph + Gemini 3 — AI-generated characters and backgrounds  |
| [chatkit-studio](./showcases/chatkit-studio/)                     | Open ChatKit Studio — explore and build embeddable chat experiences                |
| [a2a-travel](./showcases/a2a-travel/)                             | A2A + AG-UI multi-agent travel demo (LangGraph + Google ADK)                       |

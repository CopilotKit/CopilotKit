import type { FrameworkOverviewData } from "./types";
import a2a from "./a2a";
import agentSpec from "./agent-spec";
import claudeSdkPython from "./claude-sdk-python";
import claudeSdkTypescript from "./claude-sdk-typescript";
import cloudflareAgents from "./cloudflare-agents";
import googleAdk from "./google-adk";
import googleAdkJs from "./google-adk-js";
import googleAntigravity from "./google-antigravity";
import langgraphPython from "./langgraph-python";
import openaiAgentsPython from "./openai-agents-python";
import strands from "./strands";

/**
 * Map of canonical framework slug to `FrameworkOverviewData`. Consumers (the
 * `[framework]/[[...slug]]` route, sidebar nav, sitemap) read from this map.
 *
 * Only `docs_mode: generated` slugs belong here. The framework root route
 * gates Tier 1 on `overview && docsMode === "generated"`, so a record for an
 * `authored` slug is never read — that slug renders its
 * `integrations/<folder>/index.mdx` instead. Records for `ag2`, `agno`,
 * `crewai-crews`, `deepagents`, `llamaindex`, `mastra`, `ms-agent-dotnet`, `ms-agent-python` and
 * `pydantic-ai` used to sit here unreachable, duplicating the authored MDX and
 * drifting from it. Adding one back only makes sense together with flipping
 * that slug to `generated`.
 */
export const frameworkOverviews: Record<string, FrameworkOverviewData> = {
  a2a,
  "agent-spec": agentSpec,
  "claude-sdk-python": claudeSdkPython,
  "claude-sdk-typescript": claudeSdkTypescript,
  "cloudflare-agents": cloudflareAgents,
  // Authored discovery sections live in content/framework-overviews; keep
  // these slot overrides here rather than editing extracted data records.
  "google-adk": { ...googleAdk, hasAfterFeaturesMdx: true },
  "google-adk-js": googleAdkJs,
  "google-antigravity": googleAntigravity,
  "langgraph-python": {
    ...langgraphPython,
    hasAfterFeaturesMdx: true,
    cta: undefined,
  },
  // LangGraph variants share the same intro content (legacy /langgraph in
  // docs/ never differentiated python/typescript/fastapi at the landing
  // page). They share the langgraph/ content folder downstream too. Links
  // in the record currently route through /langgraph/... → langgraph-python
  // via SLUG_RENAMES; framework-aware link rewriting is a follow-up.
  "langgraph-typescript": langgraphPython,
  "langgraph-fastapi": langgraphPython,
  "openai-agents-python": openaiAgentsPython,
  strands,
  // strands-typescript shares the aws-strands/ content folder with the
  // Python strands integration; intro content is framework-agnostic
  // (mirrors how langgraph-typescript reuses langgraphPython above).
  "strands-typescript": strands,
};

export type FrameworkOverviewSlug = keyof typeof frameworkOverviews;

export type { FrameworkOverviewData } from "./types";

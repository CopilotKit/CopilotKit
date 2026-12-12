// Hand-maintained landing-page content for this framework's `/<slug>` route,
// read through `frameworkOverviews`. An earlier header credited
// `scripts/extract-framework-overviews.ts`; no such script exists in this
// repository and none ever has, so edit this file directly.
//
// This record serves three URLs — /langgraph-python, /langgraph-typescript and
// /langgraph-fastapi — so the copy stays language-neutral and the snippet below
// shows the shape all three share. Links carry the `/langgraph/` prefix and are
// rewritten to the URL-active variant by `FrameworkOverview`.
import type { FrameworkOverviewData } from "./types";

const data: FrameworkOverviewData = {
  slug: "langgraph-python",
  // "LangChain", not "LangGraph": every starter builds its agent with
  // LangChain's `create_agent` / `createAgent`, so LangChain is the framework
  // the reader writes code in, and LangGraph is the runtime under it. Copy that
  // is about the runtime (graphs, nodes, state, interrupts) still says
  // LangGraph. The docs folder (`integrations/langgraph/`), the slugs and the
  // icon key stay `langgraph`; only the user-facing label changed.
  frameworkName: "LangChain",
  iconKey: "langgraph",
  header: "Bring your LangChain agents to your users",
  subheader:
    "LangGraph runs your LangChain agent. CopilotKit gives it a surface your users can see, interrupt and steer.",
  bannerVideo:
    "https://cdn.copilotkit.ai/docs/copilotkit/videos/coagents/overview.mp4",
  guideLink: "/langgraph/quickstart",
  initCommand: "npx copilotkit@latest init",
  featuresLink:
    "https://feature-viewer.copilotkit.ai/langgraph/feature/agentic_chat",

  lede: "LangGraph gives you the graph: nodes, edges, one state object, and interrupts that stop a run mid-node. What it does not give you is the surface. Somewhere for the conversation to happen, a way to show the run while it is running, and a moment for a person to step in. Each capability below builds on something your graph already does.",
  supportedFeatures: [
    {
      title: "Generative UI",
      iconKey: "paintbrush",
      description:
        "Your nodes return state updates and tool calls as they run. CopilotKit streams both to the browser by default and renders them as React components your users watch update while the graph works.",
      documentationLink: "/langgraph/generative-ui/tool-rendering",
    },
    {
      title: "Human-in-the-loop",
      iconKey: "user",
      description:
        "A node calls interrupt() and stops mid-execution. CopilotKit catches that event, renders your own UI for the decision, and resumes the graph with the answer.",
      documentationLink: "/langgraph/human-in-the-loop/useInterrupt",
    },
    {
      title: "Shared state",
      iconKey: "repeat",
      description:
        "Your graph carries one state object from node to node. CopilotKit mirrors it into your app and back, so a user edit and a node write land in the same place.",
      documentationLink: "/langgraph/shared-state",
    },
  ],
  capabilitiesFootnote: {
    text: "Chat surfaces, headless UI, frontend tools and subagent flows work with LangChain too.",
    linkLabel: "And more",
    href: "/langgraph/build-with-agents",
  },

  connect: {
    intro:
      "Your graph stays where it runs today: LangSmith Deployment (formerly LangGraph Platform) or your own FastAPI service. CopilotKit reaches it over AG-UI, so nothing inside the graph changes.",
    filename: "app/api/copilotkit/[[...slug]]/route.ts",
    language: "ts",
    code: `import { CopilotRuntime, createCopilotRuntimeHandler } from "@copilotkit/runtime/v2";
import { LangGraphAgent } from "@copilotkit/runtime/langgraph";

const runtime = new CopilotRuntime({
  agents: {
    // A self-hosted FastAPI agent uses \`new HttpAgent({ url })\` from
    // "@ag-ui/client" here instead.
    sample_agent: new LangGraphAgent({
      deploymentUrl: process.env.LANGGRAPH_DEPLOYMENT_URL!,
      graphId: "sample_agent",
      langsmithApiKey: process.env.LANGSMITH_API_KEY!,
    }),
  },
});

const handler = createCopilotRuntimeHandler({
  runtime,
  basePath: "/api/copilotkit",
});

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
`,
    guideLink: "/langgraph/quickstart",
  },

  showcase: {
    integration: "langgraph-python",
    // Each variant has its own running cell, so /langgraph-typescript embeds
    // the TypeScript one rather than the Python one it shares this record with.
    integrationBySlug: {
      "langgraph-python": "langgraph-python",
      "langgraph-typescript": "langgraph-typescript",
      "langgraph-fastapi": "langgraph-fastapi",
    },
    intro:
      "LangChain and CopilotKit running together, in the React frontend. Every demo below is the same integration with one capability turned on.",
    // Titles are the showcase's own labels for these cells, so a reader who
    // clicks through finds the same name on the page they land on.
    demos: [
      { slug: "agentic-chat", title: "Pre-Built: CopilotChat" },
      { slug: "hitl-in-chat", title: "Human In the Loop: In-chat" },
      { slug: "shared-state-read-write", title: "Shared State: Read + Write" },
      { slug: "gen-ui-agent", title: "Generative UI: Agent State" },
    ],
  },

  // Legacy fields below. `architectureImage`, `liveDemos`, `tutorialLink` and
  // `cta` are only read by the pre-capability layout, which this record no
  // longer uses; they stay until every partner page has moved over and the old
  // branch comes out of the template in one piece.
  architectureImage:
    "https://cdn.copilotkit.ai/docs/copilotkit/images/coagents/coagents-highlevel-overview.png",
  liveDemos: [],
  tutorialLink: "/langgraph-python/quickstart",
  cta: {
    variant: "card",
    title: "Bring your LangChain agents to production",
    body: "Add persistent threads, observability, and the inspector with CopilotKit Intelligence.",
    ctaLabel: "Create a free account",
    surface: "docs_langgraph_overview",
  },
  hasAfterFeaturesMdx: true,
};

export default data;

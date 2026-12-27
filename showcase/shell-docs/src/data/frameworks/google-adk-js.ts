// Hand-maintained landing-page content for this framework's `/<slug>` route,
// read through `frameworkOverviews`.
//
// ADK JS has docs but no showcase integration yet, so this record carries no
// `showcase` block and the page ends after "Connect your agent".
import type { FrameworkOverviewData } from "./types";

const data: FrameworkOverviewData = {
  slug: "google-adk-js",
  frameworkName: "ADK JS",
  iconKey: "adk",
  header: "Bring your ADK JS agents to your users",
  subheader:
    "ADK JS runs your agents in TypeScript. CopilotKit gives them a surface your users can see, interrupt and steer.",
  guideLink: "/google-adk-js/quickstart",
  initCommand:
    "npm install @copilotkit/react-core @copilotkit/runtime @ag-ui/adk-js @google/adk",
  featuresLink:
    "https://github.com/ag-ui-protocol/ag-ui/tree/main/integrations/adk-middleware/js",

  lede: "ADK JS gives you the agent: tools, sessions and a runner, all in TypeScript. What it does not give you is the surface. Somewhere for the conversation to happen, a way to show the run while it is running, and a moment for a person to step in. Each capability below builds on something your agent already does.",
  supportedFeatures: [
    {
      title: "Generative UI",
      iconKey: "paintbrush",
      description:
        "Your agent calls tools and updates session state as it runs. CopilotKit streams both to the browser and renders them as React components your users watch update while the agent works.",
      documentationLink: "/google-adk-js/generative-ui",
    },
    {
      title: "Human-in-the-loop",
      iconKey: "user",
      description:
        "requestInputTool and requireConfirmation pause the run on the server. CopilotKit renders your component, waits for the user's answer, and resumes the run with it.",
      documentationLink: "/google-adk-js/human-in-the-loop",
    },
    {
      title: "Shared state",
      iconKey: "repeat",
      description:
        "ADK sessions keep state between turns on the server. CopilotKit mirrors it into your app and back, so a user edit and an agent write land in the same place.",
      documentationLink: "/google-adk-js/shared-state",
    },
  ],
  capabilitiesFootnote: {
    text: "Chat surfaces, headless UI, frontend tools and multi-agent flows work with ADK JS too.",
    linkLabel: "And more",
    href: "/google-adk-js/build-with-agents",
  },

  connect: {
    intro:
      "Your agent runs inside the CopilotKit runtime: ADKJSAgent from @ag-ui/adk-js wraps it in your API route, so there is no separate agent server.",
    filename: "app/api/copilotkit/[[...slug]]/route.ts",
    language: "ts",
    code: `import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import { ADKJSAgent } from "@ag-ui/adk-js";
import { Agent, InMemorySessionService } from "@google/adk";

const agent = new Agent({
  name: "assistant",
  model: "gemini-3.8-flash",
  instruction: "Be helpful and fun!",
});

const runtime = new CopilotRuntime({
  agents: {
    my_agent: new ADKJSAgent({
      appName: "demo_app",
      agent,
      sessionService: new InMemorySessionService(),
      userId: "demo_user",
    }),
  },
});

const handler = createCopilotRuntimeHandler({
  runtime,
  basePath: "/api/copilotkit",
});

export const GET = handler;
export const POST = handler;`,
    guideLink: "/google-adk-js/quickstart",
  },

  liveDemos: [],
};

export default data;

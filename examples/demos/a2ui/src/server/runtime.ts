import { HttpAgent } from "@ag-ui/client";
import { auth, clerkClient } from "@clerk/tanstack-react-start/server";
import {
  CopilotKitIntelligence,
  CopilotKitRuntime,
  createCopilotKitRuntimeHandler,
} from "@copilotkit/runtime";
import { A2UI_BASIC_AGENT_ID, AGENT_ID } from "../lib/agent";
import { serverFeatures } from "../lib/features";

/** Clerk and Intelligence keys all set: readers sign in and keep threads. */
const { stateful } = serverFeatures();

/**
 * The signed-in reader's Clerk id. Clerk's middleware read the session.
 * Stateless, nobody signs in.
 */
export async function readerId() {
  if (!stateful) return null;
  const { isAuthenticated, userId } = await auth();
  return isAuthenticated ? userId : null;
}

// Names change rarely; one lookup per reader per ten minutes is plenty.
const NAME_TTL_MS = 10 * 60 * 1000;
const names = new Map<string, { name: string; at: number }>();

async function readerName(userId: string) {
  const cached = names.get(userId);
  if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.name;
  const user = await clerkClient().users.getUser(userId);
  const name =
    user.fullName ??
    user.username ??
    user.primaryEmailAddress?.emailAddress ??
    "Reader";
  names.set(userId, { name, at: Date.now() });
  return name;
}

const agentUrl = process.env.AGENT_URL ?? "http://localhost:8014/";
const agentSecret = process.env.AGENT_SHARED_SECRET;

/** The ADK agent, naming the reader (if any) in a header it trusts. */
function deskAgent(userId: string | null) {
  return new HttpAgent({
    url: agentUrl,
    headers: {
      ...(userId ? { "x-desk-user": userId } : {}),
      ...(agentSecret ? { "x-desk-agent-secret": agentSecret } : {}),
    },
  });
}

/** The agent of the `/a2ui-client` page; see `agent/src/research_desk/basic_ui.py`. */
const basicAgent = new HttpAgent({
  url: new URL("a2ui-basic", agentUrl).toString(),
  headers: agentSecret ? { "x-desk-agent-secret": agentSecret } : {},
});

/**
 * For signed-in readers: Intelligence keeps the threads. `identifyUser`
 * gives Intelligence the Clerk user, so each reader sees only their own
 * threads. The agent is built per request with the reader's id, the key
 * under which their connected apps are found.
 *
 * Generative UI needs no option here. With the markdown transport the browser
 * sends the generative UI guide as context on each run, and the agent writes
 * A2UI into its reply as text; the runtime passes both through.
 */
const readerRuntime = stateful
  ? new CopilotKitRuntime({
      agents: async () => ({
        [AGENT_ID]: deskAgent(await readerId()),
        [A2UI_BASIC_AGENT_ID]: basicAgent,
      }),
      intelligence: new CopilotKitIntelligence({
        apiKey: process.env.CPK_INTELLIGENCE_API_KEY!,
      }),
      identifyUser: async () => {
        const userId = await readerId();
        if (!userId) throw new Error("Not signed in");
        return { id: userId, name: await readerName(userId) };
      },
    })
  : null;

/**
 * Signed out, the default, and the only runtime when stateless: the same
 * agent, nothing kept. Conversations live in the server's memory for the
 * visit, and the agent has no reader, so no connected apps.
 */
const signedOutRuntime = new CopilotKitRuntime({
  agents: {
    [AGENT_ID]: deskAgent(null),
    [A2UI_BASIC_AGENT_ID]: basicAgent,
  },
});

/** Stateless there is no reader runtime; `readerId()` is always null then. */
export const readerHandler =
  readerRuntime &&
  createCopilotKitRuntimeHandler({
    runtime: readerRuntime,
    basePath: "/api/copilotkit",
  });
export const signedOutHandler = createCopilotKitRuntimeHandler({
  runtime: signedOutRuntime,
  basePath: "/api/copilotkit",
});

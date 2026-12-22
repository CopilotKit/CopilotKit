// One Standard UI session for a CopilotKit app: a Standard UI client per
// agent and thread, the binding that moves its messages, and the bridge that
// shows its surfaces in the generative UI surface manager.
import type { AbstractAgent } from "@ag-ui/client";
import { DEFAULT_AGENT_ID, randomUUID } from "@copilotkit/shared";
import type { GenerativeUIUserEvent } from "@copilotkit/shared";
import type {
  GenerativeUI,
  GenerativeUIErrorInfo,
} from "@copilotkit/shared/generative-ui";
import { STANDARD_UI_KEY } from "@standard_ui/ag-ui";
import { createClient } from "@standard_ui/client";
import type { StandardUIClient } from "@standard_ui/client";
import type { CopilotKitCore } from "../../core/core";
import { surfaceKey } from "../surface-manager";
import type {
  GenerativeUISurfaceManager,
  GenerativeUISurfaceManagerOptions,
} from "../surface-manager";
import { createCopilotKitStandardUIBinding } from "./binding";
import { createA2UIRenderBridge } from "./bridge";
import type { StandardUIRenderBridge } from "./bridge";

/** What {@link createStandardUISession} needs. */
export interface StandardUISessionOptions {
  /** The CopilotKit core that runs the agents and holds the run properties. */
  copilotkit: Pick<
    CopilotKitCore,
    "runAgent" | "addScopedProperties" | "removeScopedProperties"
  >;
  /** The surface manager of the generative UI root. */
  manager: GenerativeUISurfaceManager;
  /** The generative UI of the app. */
  ui: GenerativeUI;
  /** Shows the surfaces. Defaults to {@link createA2UIRenderBridge}. */
  bridge?: StandardUIRenderBridge;
  /**
   * Gets the errors of the default bridge: each issue with severity
   * `error`, for example a component that the catalog does not have. Pass
   * the `reportError` of the root.
   */
  reportError?: (info: GenerativeUIErrorInfo) => void;
  /** Makes message, action and call ids. Defaults to `randomUUID`. */
  createId?: () => string;
}

/** The user write that the surface manager reports. */
type UserWrite = Parameters<
  NonNullable<GenerativeUISurfaceManagerOptions["onUserWrite"]>
>[0];

/** The client of one agent on one thread. */
interface AttachedClient {
  client: StandardUIClient;
  unsubscribe: () => void;
}

/** The JSON pointer of the client for a manager path: the root "/" is "". */
function toPointer(path: string) {
  return path === "/" ? "" : path;
}

/**
 * Creates the Standard UI session of a generative UI root.
 *
 * - `attach(agent)` gives the agent a Standard UI client for its current
 *   thread (once per agent instance and thread). A new thread gets a new
 *   client, which restores the surfaces of that thread from
 *   `agent.messages`. Its surfaces go to the bridge, scoped to that thread.
 *   Every run of the agent then carries `forwardedProps["standard-ui"]`,
 *   the envelope of the client of the thread that the agent is on when the
 *   run reads its properties.
 * - `onUserWrite` sends a user write of the manager to the client that owns
 *   the surface. Pass it as the `onUserWrite` option of the manager.
 * - `owns(threadId, surfaceId)` is true for a surface that came from a
 *   Standard UI client.
 * - `sendAction(agent, event, userMessage)` sends a user event of a surface
 *   as a Standard UI `message` action, with the client of the agent's
 *   current thread. It adds `userMessage` as the visible
 *   user message and starts a run. It resolves when the run ends.
 * - `dispose()` stops every client and removes the run properties.
 *
 * @param options - The core, the manager, the generative UI, and an
 *   optional bridge and id maker.
 *
 * @example
 * ```ts
 * let session: ReturnType<typeof createStandardUISession> | undefined;
 * const manager = new GenerativeUISurfaceManager(ui, {
 *   onUserWrite: (write) => session?.onUserWrite(write),
 * });
 * session = createStandardUISession({ copilotkit, manager, ui });
 * session.attach(agent);
 * ```
 */
export function createStandardUISession({
  copilotkit,
  manager,
  ui,
  reportError,
  bridge = createA2UIRenderBridge({ manager, ui, reportError }),
  createId = randomUUID,
}: StandardUISessionOptions) {
  /** The clients of each agent instance, by thread id. */
  const attached = new Map<AbstractAgent, Map<string, AttachedClient>>();
  /** The client that owns each surface, by surface key. */
  const owners = new Map<string, StandardUIClient>();
  /** The agent whose runs an agent id carries the envelope of: the last one attached. */
  const latestAgents = new Map<string, AbstractAgent>();
  /** The scoped property entry of each agent id. */
  const propertyIds = new Map<string, string>();

  /** The client of `agent` on its current thread, if it has one. */
  const currentClient = (agent: AbstractAgent) =>
    attached.get(agent)?.get(agent.threadId)?.client;

  /** Sends the run properties of `agentId`. Each read takes a fresh envelope. */
  const addProperties = (agentId: string) => {
    if (propertyIds.has(agentId)) return;
    const properties = {
      get [STANDARD_UI_KEY]() {
        const agent = latestAgents.get(agentId);
        return agent && currentClient(agent)?.envelope();
      },
    };
    const id = copilotkit.addScopedProperties({
      properties,
      agentIds: [agentId],
    });
    propertyIds.set(agentId, id);
  };

  /** The client of `agent` on its current thread, made and wired on the first call. */
  const clientOf = (agent: AbstractAgent) => {
    const known = currentClient(agent);
    if (known !== undefined) return known;
    const { threadId } = agent;
    const client = createClient({
      binding: createCopilotKitStandardUIBinding({
        copilotkit,
        agent,
        createId,
        threadId,
      }),
      createId,
    });
    const scope = { threadId, agentId: agent.agentId };
    const unsubscribe = client.subscribe((event) => {
      if (event.type !== "issue") {
        owners.set(surfaceKey(threadId, event.surfaceId), client);
      }
      bridge.receive(event, scope);
    });
    // The client connects the binding while it is created, so the surfaces
    // that the agent history restored came before this listener. They go to
    // the bridge as restores: events with no message.
    const restored = client.getSurfaces();
    for (const surface of restored.values()) {
      owners.set(surfaceKey(threadId, surface.surfaceId), client);
      bridge.receive(
        {
          type: "created",
          surfaceId: surface.surfaceId,
          surface,
          previous: undefined,
          changed: [],
        },
        scope,
      );
    }
    const threads = attached.get(agent) ?? new Map<string, AttachedClient>();
    threads.set(threadId, { client, unsubscribe });
    attached.set(agent, threads);
    return client;
  };

  const attach = (agent: AbstractAgent) => {
    clientOf(agent);
    const agentId = agent.agentId ?? DEFAULT_AGENT_ID;
    latestAgents.set(agentId, agent);
    addProperties(agentId);
  };

  const onUserWrite = ({ threadId, surfaceId, path, value }: UserWrite) => {
    const client = owners.get(surfaceKey(threadId, surfaceId));
    client?.setData(surfaceId, toPointer(path), value);
  };

  const owns = (threadId: string, surfaceId: string) =>
    owners.has(surfaceKey(threadId, surfaceId));

  const sendAction = async (
    agent: AbstractAgent,
    event: GenerativeUIUserEvent,
    userMessage: string,
  ) => {
    await clientOf(agent).action({
      surfaceId: event.surfaceId,
      componentId: event.componentId,
      name: event.name,
      params: event.context,
      delivery: "message",
      userMessage,
      ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
    });
  };

  const dispose = () => {
    for (const threads of attached.values()) {
      for (const { client, unsubscribe } of threads.values()) {
        unsubscribe();
        client.dispose();
      }
    }
    for (const id of propertyIds.values())
      copilotkit.removeScopedProperties(id);
    attached.clear();
    owners.clear();
    latestAgents.clear();
    propertyIds.clear();
    bridge.dispose();
  };

  return { attach, onUserWrite, owns, sendAction, dispose };
}

/** The session that {@link createStandardUISession} returns. */
export type StandardUISession = ReturnType<typeof createStandardUISession>;

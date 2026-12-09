// The Standard UI binding of a CopilotKit agent. The agent's `standard-ui`
// activities reach the Standard UI client as the messages they came from.
// Each envelope that the client sends starts a CopilotKit run, with the
// envelope in `forwardedProps["standard-ui"]`.
import type { AbstractAgent, AgentSubscriber, Message } from "@ag-ui/client";
import type { ResumeEntry } from "@ag-ui/core";
import { randomUUID } from "@copilotkit/shared";
import { isRecord } from "@copilotkit/shared/generative-ui";
import {
  ACTIVITY_TYPE,
  CUSTOM_EVENT_NAME,
  STANDARD_UI_KEY,
  decodeContent,
  decodeDelta,
  surfaceIdOf,
} from "@standard_ui/ag-ui";
import type { Decoded } from "@standard_ui/ag-ui";
import type {
  ActionMessage,
  Binding,
  ReceiveOptions,
  RendererEnvelope,
} from "@standard_ui/client";
import type { CopilotKitCore } from "../../core/core";

type Receive = (message: unknown, options?: ReceiveOptions) => void;

/** What {@link createCopilotKitStandardUIBinding} needs. */
export interface CopilotKitStandardUIBindingOptions {
  /** The CopilotKit core that runs the agent. */
  copilotkit: Pick<CopilotKitCore, "runAgent">;
  /** The agent whose activities and runs the binding uses. */
  agent: AbstractAgent;
  /** Makes message ids. Defaults to `randomUUID` of `@copilotkit/shared`. */
  createId?: () => string;
  /**
   * The thread of the binding. While the agent is on another thread, the
   * binding skips the events and the history of the agent. Left out, it
   * reads them on every thread.
   */
  threadId?: string;
}

/** The surface id in an activity content, if it has one. */
function contentSurfaceId(content: unknown) {
  return isRecord(content) && typeof content.surfaceId === "string"
    ? content.surfaceId
    : undefined;
}

/** The user message text of a `message` action: its own, else its name and params. */
function actionText(action: ActionMessage) {
  if (action.userMessage !== undefined) return action.userMessage;
  return action.params === undefined
    ? action.name
    : `${action.name} ${JSON.stringify(action.params)}`;
}

/**
 * Creates the Standard UI binding of one CopilotKit agent, for
 * `createClient({ binding })` of `@standard_ui/client`.
 *
 * - In: `ACTIVITY_SNAPSHOT` and `ACTIVITY_DELTA` events of activity type
 *   `standard-ui` reach the client as the Standard UI messages they came
 *   from. A `CUSTOM` event named `standard-ui` carries one whole message.
 *   The `standard-ui` activity messages of the agent restore their surfaces
 *   at connect and on each `MESSAGES_SNAPSHOT`.
 * - Out: `send` starts a run with `copilotkit.runAgent`, with the envelope in
 *   `forwardedProps["standard-ui"]`. A `message` action first adds a user
 *   message: `action.userMessage`, else the action name and its params as
 *   JSON. A string `input` adds a user message too. `toolResult` adds a tool
 *   message for `action.toolCallId`. `resume` answers the interrupt of
 *   `action.interruptId`. `interrupt` aborts the run.
 * - When the run does not start (for example, the request fails), the added
 *   messages are taken back and the promise rejects, so the client puts its
 *   queued items back.
 * - With `threadId`, the binding reads only that thread: an app that moves
 *   one agent between threads makes one client and binding per thread.
 *
 * @param options - The core, the agent, an optional id maker and an
 *   optional thread.
 *
 * @example
 * ```ts
 * const client = createClient({
 *   binding: createCopilotKitStandardUIBinding({ copilotkit, agent }),
 * });
 * ```
 */
export function createCopilotKitStandardUIBinding({
  copilotkit,
  agent,
  createId = randomUUID,
  threadId,
}: CopilotKitStandardUIBindingOptions): Binding {
  let receive: Receive | undefined;
  /** True while the agent is on another thread than the binding. */
  const isOtherThread = () =>
    threadId !== undefined && agent.threadId !== threadId;
  /** The version of each live surface, from its activity content. */
  const versions = new Map<string, string | undefined>();

  const deliver = (decoded: Decoded) => {
    const receiveOptions: ReceiveOptions =
      decoded.version === undefined ? {} : { outerVersion: decoded.version };
    for (const message of decoded.messages) receive?.(message, receiveOptions);
  };

  /** Rebuilds the surfaces of the Standard UI activities that the client does not have yet. */
  const restore = (messages: readonly Message[]) => {
    if (isOtherThread()) return;
    for (const message of messages) {
      const isStandardUI =
        message.role === "activity" && message.activityType === ACTIVITY_TYPE;
      if (!isStandardUI) continue;
      const surfaceId = contentSurfaceId(message.content);
      if (surfaceId === undefined || versions.has(surfaceId)) continue;
      const decoded = decodeContent(message.content);
      if (decoded.messages.length > 0) versions.set(surfaceId, decoded.version);
      deliver(decoded);
    }
  };

  const subscriber: AgentSubscriber = {
    onActivitySnapshotEvent: ({ event }) => {
      if (event.activityType !== ACTIVITY_TYPE || isOtherThread()) return;
      const content: unknown = event.content;
      const surfaceId =
        surfaceIdOf(event.messageId) ??
        contentSurfaceId(content) ??
        event.messageId;
      // A snapshot that does not replace leaves the surface as it is.
      if (event.replace === false && versions.has(surfaceId)) return;
      const decoded = decodeContent(content);
      versions.set(surfaceId, decoded.version);
      deliver(decoded);
    },
    onActivityDeltaEvent: ({ event, activityMessage }) => {
      if (event.activityType !== ACTIVITY_TYPE || isOtherThread()) return;
      const stored: unknown = activityMessage?.content;
      const surfaceId =
        surfaceIdOf(event.messageId) ??
        contentSurfaceId(stored) ??
        event.messageId;
      const storedVersion =
        isRecord(stored) && typeof stored.standardUI === "string"
          ? stored.standardUI
          : undefined;
      const version = versions.get(surfaceId) ?? storedVersion;
      const decoded = decodeDelta(surfaceId, event.patch, version);
      deliver(decoded);
      const isClosed = decoded.messages.some(
        (message) => isRecord(message) && message.type === "surface.delete",
      );
      if (isClosed) versions.delete(surfaceId);
    },
    onMessagesSnapshotEvent: ({ event }) => restore(event.messages),
    onCustomEvent: ({ event }) => {
      if (event.name !== CUSTOM_EVENT_NAME || isOtherThread()) return;
      receive?.(event.value);
    },
  };

  /**
   * Adds `messages`, then starts one run with the envelope. Resolves when
   * the run and its follow-ups end. Rejects when the run did not start.
   */
  const run = async (
    envelope: RendererEnvelope,
    messages: Message[],
    resume?: ResumeEntry[],
  ) => {
    const added = [...messages];
    if (envelope.action !== undefined) {
      added.push({
        id: createId(),
        role: "user",
        content: actionText(envelope.action),
      });
    }
    if (added.length > 0) agent.addMessages(added);

    // An object, so that TypeScript does not narrow the flag that the
    // subscriber sets to `false`.
    const runState = { started: false };
    let failure: unknown;
    const watch = agent.subscribe({
      onRunStartedEvent: () => {
        runState.started = true;
      },
    });
    try {
      await copilotkit.runAgent({
        agent,
        forwardedProps: { [STANDARD_UI_KEY]: envelope },
        ...(resume === undefined ? {} : { resume }),
      });
    } catch (error) {
      failure = error;
    } finally {
      watch.unsubscribe();
    }
    if (runState.started) return;
    // The producer did not get the envelope: take the new messages back.
    const ids = new Set(added.map((message) => message.id));
    agent.setMessages(agent.messages.filter((message) => !ids.has(message.id)));
    throw failure instanceof Error
      ? failure
      : new Error("The agent run did not start.");
  };

  /** The messages of `client.flush(input)`: a string is a user message. */
  const inputMessages = (input: unknown): Message[] => {
    if (input === undefined) return [];
    if (typeof input === "string") {
      return [{ id: createId(), role: "user", content: input }];
    }
    throw new TypeError(
      "The flush input of the CopilotKit Standard UI binding must be a string.",
    );
  };

  return {
    connect: (deliverTo) => {
      receive = deliverTo;
      const subscription = agent.subscribe(subscriber);
      restore(agent.messages);
      return () => {
        subscription.unsubscribe();
        receive = undefined;
      };
    },
    send: async (envelope, input) => run(envelope, inputMessages(input)),
    interrupt: () => agent.abortRun(),
    toolResult: async (action, envelope) => {
      if (action.toolCallId === undefined) {
        throw new Error(
          "An action with delivery toolResult needs a toolCallId.",
        );
      }
      return run(envelope, [
        {
          id: createId(),
          role: "tool",
          toolCallId: action.toolCallId,
          content: JSON.stringify(action),
        },
      ]);
    },
    resume: async (action, envelope) => {
      if (action.interruptId === undefined) {
        throw new Error("An action with delivery resume needs an interruptId.");
      }
      const isAccepted =
        action.outcome === undefined || action.outcome === "accept";
      return run(
        envelope,
        [],
        [
          {
            interruptId: action.interruptId,
            status: isAccepted ? "resolved" : "cancelled",
            payload: action,
          },
        ],
      );
    },
  };
}

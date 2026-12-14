import { useEffect, useMemo, useRef } from "react";
import type { AbstractAgent } from "@ag-ui/client";
import {
  COPILOTKIT_FORWARDED_PROPS_KEY,
  DEFAULT_AGENT_ID,
  GENERATIVE_UI_ACTIVITY_TYPE,
  randomUUID,
  toA2UIActionMessage,
} from "@copilotkit/shared";
import type { A2UIActionMessage } from "@copilotkit/shared";
import type { CopilotKitCoreReact } from "../lib/react-core";
import { useShallowStableRef } from "../lib/shallow-stable-ref";
import {
  buildActionMessageText,
  envelopeOptionsFor,
  surfaceLabelResolver,
} from "@copilotkit/core/generative-ui";
import {
  createGenerativeUIDebugSource,
  describeGenerativeUIRun,
} from "@copilotkit/core/generative-ui";
import { createGenerativeUIDispatcher } from "@copilotkit/core/generative-ui";
import { GenerativeUIError } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIErrorInfo } from "@copilotkit/shared/generative-ui";
import { parseGenerativeUISurfaceContent } from "./activity";
import { catalogIdsOf } from "./catalog";
import { buildGenerativeUIEnvelope } from "@copilotkit/core/generative-ui";
import type {
  GenerativeUIConfig,
  GenerativeUIRuntime,
} from "./runtime-context";
import { useGenerativeUIMarkdownContext } from "./markdown/context";
import { getMarkdownSurfaceSource } from "@copilotkit/core/generative-ui";
import {
  activityFunctionCalls,
  createFunctionCallRunner,
  markdownFunctionCalls,
} from "@copilotkit/core/generative-ui";
import type { ReadonlyMessages } from "@copilotkit/core/generative-ui";
import { GenerativeUISurfaceManager } from "@copilotkit/core/generative-ui";

const isDevelopment = () => process.env.NODE_ENV !== "production";

/**
 * The malformed-content warnings already printed, by manager, so each
 * distinct issue warns once while the manager lives.
 */
const warnedMalformed = new WeakMap<GenerativeUISurfaceManager, Set<string>>();

/**
 * Ingests the surface activity messages of `messages`. A message whose
 * content is malformed (for example `null`) is skipped, in development with a
 * warning once for each distinct issue, so it cannot throw inside the
 * agent's run; the messages after it are still ingested.
 *
 * @returns Whether at least one surface activity was ingested.
 */
function ingestMessages(
  manager: GenerativeUISurfaceManager,
  agent: AbstractAgent,
  messages: ReadonlyMessages,
) {
  const { threadId } = agent;
  if (!threadId) return false;
  let ingestedAny = false;
  for (const message of messages) {
    if (
      message.role !== "activity" ||
      message.activityType !== GENERATIVE_UI_ACTIVITY_TYPE
    ) {
      continue;
    }
    const parsed = parseGenerativeUISurfaceContent(message.content);
    if (parsed.content) {
      manager.ingest(threadId, agent.agentId, parsed.content);
      ingestedAny = true;
      continue;
    }
    if (!isDevelopment()) continue;
    const warning = `[generativeUI] skipped an activity message of thread ${JSON.stringify(threadId)}: its content is malformed: ${parsed.issues.join("; ")}.`;
    let warned = warnedMalformed.get(manager);
    if (!warned) {
      warned = new Set();
      warnedMalformed.set(manager, warned);
    }
    if (warned.has(warning)) continue;
    warned.add(warning);
    console.warn(warning);
  }
  return ingestedAny;
}

/** Provider-side wiring: manager, dispatcher, agent subscriptions, envelope. */
export function useGenerativeUIRoot(
  copilotkit: CopilotKitCoreReact,
  config: GenerativeUIConfig | undefined,
): GenerativeUIRuntime | null {
  const configRef = useRef(config);
  configRef.current = config;
  // A new array with the same ids must not reconcile the watches again.
  const agentIdsKey =
    config?.agentIds === undefined ? "" : JSON.stringify(config.agentIds);
  const reconcilePassiveWatchesRef = useRef<
    ((agentIds: string[] | undefined) => void) | null
  >(null);
  const ui = config?.ui;
  const transport = config?.transport ?? "tool";
  const theme = useShallowStableRef(config?.theme);

  // The parts that live as long as `ui`. The surfaces are in the manager, so
  // a new theme or transport does not remount them.
  const core = useMemo(() => {
    if (!ui) return null;
    // Never throws: it is called from rendering, ingestion and event handlers,
    // and a throwing host `onError` must not break any of them.
    const reportError = (info: GenerativeUIErrorInfo) => {
      try {
        configRef.current?.errorBoundary?.onError?.(info);
      } catch (hostError) {
        if (isDevelopment()) {
          console.error(
            "[generativeUI] errorBoundary.onError threw:",
            hostError,
          );
        }
      }
      if (isDevelopment()) {
        console.warn(
          `[generativeUI] ${info.kind} error in ${info.surfaceId}${info.componentId ? `/${info.componentId}` : ""}: ${info.error?.message}`,
        );
      }
    };
    const manager = new GenerativeUISurfaceManager(ui, {
      onOperationRejected: ({ surfaceId, index, reason }) =>
        reportError({
          kind: "operation",
          surfaceId,
          error: new Error(`operation ${index} rejected: ${reason}`),
        }),
    });
    const dispatcher = createGenerativeUIDispatcher({
      getDeclared: () => ui.functions,
      onError: ({ name, origin, error }) => {
        if ("functionCallId" in origin) {
          // The model gets this error in the answer of the call. The error
          // info of `onError` needs a surface, and this call has none.
          if (isDevelopment()) {
            console.warn(
              `[generativeUI] function call ${origin.functionCallId} to "${name}" failed: ${error.message}`,
            );
          }
          return;
        }
        reportError({ kind: "function", ...origin, error });
      },
    });
    const functionCalls = createFunctionCallRunner({
      core: copilotkit,
      dispatcher,
      manifest: {
        catalogId: ui.id,
        catalogIds: catalogIdsOf(ui),
        components: ui.manifestComponents,
      },
      // As for a frontend-tool follow-up: let React commit the state that
      // the handlers set, so that the follow-up run reads it.
      settle: () => copilotkit.waitForPendingFrameworkUpdates(),
      warn: (message, error) => {
        if (isDevelopment()) console.warn(message, error);
      },
    });
    // The agents with an event on its way to a run. Set before the run
    // starts, so a repeat click in the same tick is caught too.
    const forwardingAgents = new Set<AbstractAgent>();
    /**
     * The action of a user event, as an envelope entry scoped to the agent
     * the user acted on, for the run that the event starts: the structured
     * form of the user message. It is set before the run starts and dropped
     * when the run is over, so a suggestion request or a follow-up run
     * (both read the properties with no run start) does not carry the same
     * action again, and another agent never gets a click meant for this one.
     * The entry comes after the shared envelope, so it wins for its agent;
     * `refreshActions` keeps it last when the shared envelope is set again.
     */
    const actions = new Map<
      AbstractAgent,
      {
        id: string;
        action: A2UIActionMessage;
        /** Drops the action when the run ends, before any follow-up run. */
        subscription: { unsubscribe(): void };
      }
    >();
    const dropAction = (agent: AbstractAgent) => {
      const entry = actions.get(agent);
      if (!entry) return;
      entry.subscription.unsubscribe();
      copilotkit.removeScopedProperties(entry.id);
      actions.delete(agent);
    };
    const setAction = (agent: AbstractAgent, action: A2UIActionMessage) => {
      const previous = actions.get(agent);
      previous?.subscription.unsubscribe();
      if (previous) copilotkit.removeScopedProperties(previous.id);
      actions.delete(agent);
      const latest = configRef.current;
      if (!latest) return;
      const envelope = buildGenerativeUIEnvelope(
        { ui, manager, dispatcher },
        agent.threadId,
        { ...envelopeOptionsFor(latest), action },
      );
      const id = copilotkit.addScopedProperties({
        properties: { [COPILOTKIT_FORWARDED_PROPS_KEY]: { ui: envelope } },
        agentIds:
          agent.agentId === undefined ? latest.agentIds : [agent.agentId],
      });
      // The run ends before `runAgent` resolves: a frontend tool makes a
      // follow-up run first, and that run must not carry the action again.
      // The agent itself says when its run is over.
      const subscription = agent.subscribe({
        onRunFinalized: () => dropAction(agent),
        onRunFailed: () => dropAction(agent),
      });
      actions.set(agent, { id, action, subscription });
    };
    const refreshActions = () => {
      for (const [agent, { action }] of [...actions]) setAction(agent, action);
    };
    const dropAllActions = () => {
      for (const agent of [...actions.keys()]) dropAction(agent);
    };
    const forwardEvent: GenerativeUIRuntime["forwardEvent"] = async (
      event,
      agentId,
    ) => {
      const fail = (message: string) => {
        const error = new GenerativeUIError("event_forward_failed", message);
        reportError({
          kind: "event",
          surfaceId: event.surfaceId,
          componentId: event.componentId,
          error,
        });
        return { ok: false as const, error };
      };
      const agent = copilotkit.getAgent(agentId ?? DEFAULT_AGENT_ID);
      if (!agent) {
        return fail(`No agent "${agentId}" to receive "${event.name}"`);
      }
      // An event is a one-click send. While the agent runs, or another event
      // is on its way, a second one is almost always a repeat: a double
      // click, or a click while the reply streams. Sending it would start a
      // second run and derail the chat, so it is dropped. The component gets
      // `agent_busy`; it is not an error of the UI, so nothing is reported.
      if (agent.isRunning || forwardingAgents.has(agent)) {
        return {
          ok: false as const,
          error: new GenerativeUIError(
            "agent_busy",
            `"${event.name}" was not sent: the agent is running`,
          ),
        };
      }
      forwardingAgents.add(agent);
      try {
        // A visible user message: the user and the model both see the event.
        const surface = agent.threadId
          ? manager.getSurface(agent.threadId, event.surfaceId)
          : undefined;
        const resolveLabel = surface
          ? surfaceLabelResolver(surface)
          : undefined;
        agent.addMessage({
          id: randomUUID(),
          role: "user",
          content: buildActionMessageText(event, resolveLabel),
        });
        // Set now, not at the run start: while another agent runs, this
        // run starts with no run-start notification.
        setAction(agent, toA2UIActionMessage(event));
        await copilotkit.runAgent({ agent });
        return { ok: true, result: undefined };
      } catch (cause) {
        return fail(
          `Forwarding "${event.name}" failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      } finally {
        forwardingAgents.delete(agent);
        dropAction(agent);
      }
    };
    return {
      manager,
      dispatcher,
      ui,
      forwardEvent,
      reportError,
      functionCalls,
      refreshActions,
      dropAllActions,
    };
  }, [ui, copilotkit]);

  // A new object when the theme or the transport changes, so that the
  // components that read them render again.
  const runtime = useMemo<GenerativeUIRuntime | null>(() => {
    if (!core) return null;
    const { manager, dispatcher, forwardEvent, reportError } = core;
    return {
      manager,
      dispatcher,
      ui: core.ui,
      forwardEvent,
      reportError,
      transport,
      theme,
      get config() {
        // `core` exists only while the provider has a config. After the
        // config is removed, nothing reads this runtime again.
        return configRef.current ?? { ui: core.ui };
      },
      get errorFallback() {
        return configRef.current?.errorBoundary?.fallback;
      },
    };
  }, [core, transport, theme]);

  useEffect(() => {
    if (!core) return;
    /**
     * The agents that the root reads. `passive`: the agent is registered and
     * in scope. `fromRun`: a run of the agent started while the root was
     * mounted. A run-started agent stays read, in scope or not.
     */
    const watches = new Map<
      AbstractAgent,
      {
        subscription: { unsubscribe(): void };
        passive: boolean;
        fromRun: boolean;
      }
    >();
    /** The agent whose thread the named targets show, if the root chose one. */
    let activeOwner: AbstractAgent | undefined;
    /** The thread that `activeOwner` selected, whatever its `threadId` is now. */
    let activeOwnerThread: string | undefined;
    let envelopeId: string | undefined;
    // The inspector reads the catalog, the surfaces, and the runs from it.
    const debug = createGenerativeUIDebugSource(core, () => {
      const latest = configRef.current ?? { ui: core.ui };
      return {
        options: envelopeOptionsFor(latest),
        agentIds: latest.agentIds,
      };
    });
    copilotkit.ɵsetGenerativeUIDebugSource(debug.source);
    const removeEnvelope = () => {
      if (envelopeId === undefined) return;
      copilotkit.removeScopedProperties(envelopeId);
      envelopeId = undefined;
    };
    const isAgentInScope = (
      agent: AbstractAgent,
      agentIds: string[] | undefined,
    ) => !agentIds || agentIds.includes(agent.agentId ?? "");
    /**
     * Sets the shared envelope of the run. The action entries of the agents
     * with a user event under way (see `forwardEvent`) are set again after
     * it, so they stay the last entries and win for their agents.
     */
    const setEnvelope = (agent: AbstractAgent, latest: GenerativeUIConfig) => {
      removeEnvelope();
      const run = describeGenerativeUIRun(
        core,
        agent.threadId,
        envelopeOptionsFor(latest),
      );
      envelopeId = copilotkit.addScopedProperties({
        properties: {
          [COPILOTKIT_FORWARDED_PROPS_KEY]: { ui: run.envelope },
        },
        agentIds: latest.agentIds,
      });
      core.refreshActions();
      if (isAgentInScope(agent, latest.agentIds)) {
        debug.recordRun({
          ...run,
          agentId: agent.agentId,
          threadId: agent.threadId,
          startedAt: Date.now(),
        });
      }
    };
    /**
     * The tool transport reads the surface activity messages. The markdown
     * transport reads the ```a2ui fences of the assistant messages, and
     * builds the surfaces of the thread from them again on each change.
     * Both give their function calls to the one runner.
     *
     * The named targets show the active thread. A run start picks it
     * (`authoritative`). Otherwise an agent takes it only when it is the
     * agent that picked it and its thread changed, or when no thread is
     * active and its thread has surfaces. A background agent never takes
     * it from the agent that shows a thread.
     */
    const readMessages = (
      agent: AbstractAgent,
      messages: ReadonlyMessages,
      running: boolean,
      authoritative = false,
    ) => {
      const requests = activityFunctionCalls(messages);
      const { threadId } = agent;
      let hasSurfaces = false;
      if (configRef.current?.transport !== "markdown") {
        hasSurfaces = ingestMessages(core.manager, agent, messages);
      } else if (threadId) {
        const source = getMarkdownSurfaceSource(core);
        const calls = source.sync(threadId, agent.agentId, messages, {
          running,
        });
        hasSurfaces = source.hasSurfaces(threadId, agent.agentId);
        requests.push(...markdownFunctionCalls(calls));
      }
      if (authoritative) {
        activeOwner = agent;
        activeOwnerThread = threadId;
        if (threadId) core.manager.setActiveThread(threadId);
      } else if (threadId) {
        const active = core.manager.getActiveThread();
        if (
          (agent === activeOwner && threadId !== active) ||
          (active === undefined && hasSurfaces)
        ) {
          core.manager.setActiveThread(threadId);
          activeOwner = agent;
          activeOwnerThread = threadId;
        }
      }
      core.functionCalls.run(agent, requests, messages, running);
    };
    const watchAgent = (
      agent: AbstractAgent,
      source: "passive" | "run",
      syncExisting = true,
    ) => {
      const existing = watches.get(agent);
      if (existing) {
        if (source === "passive") existing.passive = true;
        else existing.fromRun = true;
        return;
      }
      const subscription = agent.subscribe({
        onMessagesChanged: ({ messages }) =>
          readMessages(agent, messages, agent.isRunning),
        // The last message is final now. An open fence in it is final
        // too, so its surface is no longer "streaming". The function
        // calls of the run get their answers now.
        onRunFinalized: () => readMessages(agent, agent.messages, false),
        onRunFailed: () => readMessages(agent, agent.messages, false),
      });
      watches.set(agent, {
        subscription,
        passive: source === "passive",
        fromRun: source === "run",
      });
      if (syncExisting && agent.messages.length > 0) {
        readMessages(agent, agent.messages, agent.isRunning);
      }
    };
    /**
     * Makes the passive watches match the registry and the scope: an agent
     * that is gone or out of scope is no longer read, unless a run of it
     * started; a registered agent in scope is read.
     */
    const reconcilePassiveWatches = (
      agents: Record<string, AbstractAgent>,
      agentIds: string[] | undefined,
    ) => {
      const registered = new Set(Object.values(agents));
      let releasedOwner = false;
      for (const [agent, entry] of watches) {
        if (
          entry.passive &&
          (!registered.has(agent) || !isAgentInScope(agent, agentIds))
        ) {
          entry.passive = false;
          if (!entry.fromRun) {
            entry.subscription.unsubscribe();
            watches.delete(agent);
            if (activeOwner === agent) {
              const ownedThread = activeOwnerThread;
              activeOwner = undefined;
              activeOwnerThread = undefined;
              // Never clear a thread that an external caller selected.
              if (
                ownedThread !== undefined &&
                core.manager.getActiveThread() === ownedThread
              ) {
                releasedOwner = true;
              }
            }
          }
        }
      }
      // Named targets must not keep showing the thread of a released agent.
      if (releasedOwner) core.manager.setActiveThread(undefined);
      for (const agent of registered) {
        if (isAgentInScope(agent, agentIds)) watchAgent(agent, "passive");
      }
      // An agent that was already watched may claim the thread that is free.
      if (releasedOwner && core.manager.getActiveThread() === undefined) {
        for (const agent of watches.keys()) {
          if (agent.messages.length > 0) {
            readMessages(agent, agent.messages, agent.isRunning);
          }
          if (core.manager.getActiveThread() !== undefined) break;
        }
      }
    };
    reconcilePassiveWatchesRef.current = (agentIds) =>
      reconcilePassiveWatches(copilotkit.agents, agentIds);
    const subscription = copilotkit.subscribe({
      onAgentsChanged: ({ agents }) =>
        reconcilePassiveWatches(agents, configRef.current?.agentIds),
      // Core awaits this before it reads the properties for the run, so the
      // envelope set here goes with this run. Tool-call follow-up runs do not
      // fire it. The scoped entry stays until the next run start replaces it,
      // so the follow-up runs send the same envelope.
      onAgentRunStarted: ({ agent }) => {
        core.manager.setActiveThread(agent.threadId);
        activeOwner = agent;
        activeOwnerThread = agent.threadId;
        const latest = configRef.current;
        if (latest) setEnvelope(agent, latest);
        // Per-thread clones are not in `copilotkit.agents`; watch the running
        // instance too. Its existing messages are read once, below, as
        // running, so an unwatched clone is never read as idle first.
        watchAgent(agent, "run", false);
        // The run starts now, but the agent is not marked as running yet.
        readMessages(agent, agent.messages, true, true);
      },
    });
    reconcilePassiveWatches(copilotkit.agents, configRef.current?.agentIds);
    return () => {
      subscription.unsubscribe();
      reconcilePassiveWatchesRef.current = null;
      for (const entry of watches.values()) entry.subscription.unsubscribe();
      watches.clear();
      // Stop advertising a generative UI that is no longer mounted.
      core.dropAllActions();
      removeEnvelope();
      if (copilotkit.ɵgenerativeUIDebugSource === debug.source) {
        copilotkit.ɵsetGenerativeUIDebugSource(undefined);
      }
    };
  }, [core, copilotkit]);

  // The scope can change with no remount of the provider.
  useEffect(() => {
    const scopedAgentIds: string[] | undefined = agentIdsKey
      ? JSON.parse(agentIdsKey)
      : undefined;
    reconcilePassiveWatchesRef.current?.(scopedAgentIds);
  }, [agentIdsKey]);

  useGenerativeUIMarkdownContext(copilotkit, core, {
    enabled: config?.transport === "markdown" && config.sendContext !== false,
    agentIds: config?.agentIds,
  });

  return runtime;
}

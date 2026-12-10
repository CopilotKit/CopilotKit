import type { AbstractAgent, Message, Tool } from "@ag-ui/client";
import { HttpAgent } from "@ag-ui/client";
import { ProxiedCopilotRuntimeAgent } from "../agent";
import { randomUUID, partialJSONParse } from "@copilotkit/shared";
import type { CopilotKitCore } from "./core";
import type { CopilotKitCoreGetSuggestionsResult } from "./core";
import type { CopilotKitCoreFriendsAccess } from "./core";
import type {
  DynamicSuggestionsConfig,
  StaticSuggestionsConfig,
  Suggestion,
  SuggestionsConfig,
} from "../types";

/**
 * The minimal cancellation surface a running suggestion generation exposes.
 * Both a cloned `AbstractAgent` (via `abortRun`) and the stateless fetch shim
 * (which aborts an `AbortController`) satisfy this, so `clearSuggestions` can
 * cancel either uniformly.
 */
interface AbortableSuggestionRun {
  /** The slot in `_suggestions` this generation fills. */
  suggestionId: string;
  abortRun(): void;
}

/**
 * Manages suggestion generation, streaming, and lifecycle for CopilotKitCore.
 * Handles both dynamic (AI-generated) and static suggestions.
 */
export class SuggestionEngine {
  private _suggestionsConfig: Record<string, SuggestionsConfig> = {};
  private _suggestions: Record<string, Record<string, Suggestion[]>> = {};
  private _runningSuggestions: Record<string, AbortableSuggestionRun[]> = {};
  /**
   * The last `getSuggestions` result per agent, with the per-generation
   * arrays it was built from. Each generation's array is replaced (never
   * mutated) on change, so comparing those references tells whether the
   * cached result is still current.
   */
  private _snapshots = new Map<
    string,
    {
      parts: Suggestion[][];
      result: CopilotKitCoreGetSuggestionsResult;
    }
  >();
  /**
   * The conversation a consumer's generated suggestions belong to, and the
   * slots they fill in `_suggestions`. One reload seeds every generation from
   * the same thread. Once the consumer shows another thread, those
   * generations are aborted and their suggestions dropped (see
   * `syncThread`); static suggestions do not depend on the conversation and
   * stay.
   */
  private _generated: Record<
    string,
    { threadId: string | undefined; suggestionIds: Set<string> }
  > = {};
  /**
   * The config each slot in `_suggestions` came from, per agent. Removing a
   * config removes the slots it produced. Reset with the agent's slots.
   */
  private _slotConfigIds: Record<string, Record<string, string>> = {};

  constructor(private core: CopilotKitCore) {}

  /** The core's friend API, which the public `CopilotKitCore` type hides. */
  private get friends() {
    return this.core as unknown as CopilotKitCoreFriendsAccess;
  }

  /**
   * Initialize with suggestion configs
   */
  initialize(suggestionsConfig: SuggestionsConfig[]): void {
    for (const config of suggestionsConfig) {
      this._suggestionsConfig[randomUUID()] = config;
    }
  }

  /**
   * Add a suggestion configuration
   * @returns The ID of the created config
   */
  addSuggestionsConfig(config: SuggestionsConfig): string {
    const id = randomUUID();
    this._suggestionsConfig[id] = config;
    void this.notifySuggestionsConfigChanged();
    return id;
  }

  /**
   * Remove a suggestion configuration by ID
   */
  removeSuggestionsConfig(id: string): void {
    delete this._suggestionsConfig[id];
    this.removeSuggestionsOfConfig(id);
    void this.notifySuggestionsConfigChanged();
  }

  /**
   * Drop what config `configId` produced, for every agent: its suggestions
   * leave the list and its in-flight generations are aborted. Suggestions
   * from other configs stay, so nothing is generated again.
   */
  private removeSuggestionsOfConfig(configId: string): void {
    for (const [agentId, slotConfigIds] of Object.entries(
      this._slotConfigIds,
    )) {
      const removed = new Set(
        Object.keys(slotConfigIds).filter(
          (suggestionId) => slotConfigIds[suggestionId] === configId,
        ),
      );
      if (removed.size === 0) continue;

      const slots = this._suggestions[agentId] ?? {};
      for (const suggestionId of removed) {
        delete slotConfigIds[suggestionId];
        delete slots[suggestionId];
      }

      const running = this._runningSuggestions[agentId] ?? [];
      const stillRunning = running.filter(
        (run) => !removed.has(run.suggestionId),
      );
      for (const run of running) {
        if (removed.has(run.suggestionId)) run.abortRun();
      }
      if (stillRunning.length === 0) {
        delete this._runningSuggestions[agentId];
      } else {
        this._runningSuggestions[agentId] = stillRunning;
      }

      void this.notifySuggestionsChanged(
        agentId,
        Object.values(slots).flat(),
        "config removed",
      );
    }
  }

  /**
   * Reload suggestions for a specific agent
   * This triggers generation of new suggestions based on current configs
   */
  public reloadSuggestions(agentId: string): void {
    this.clearSuggestions(agentId);

    // The agent may legitimately be missing here (e.g. runtime info still loading,
    // or the consumer agent is configured but not yet registered) — static suggestions
    // don't need it, only dynamic generation does. Treat that case as "no messages yet"
    // and process static configs anyway.
    const agent = this.friends.getAgent(agentId);

    const messageCount = agent?.messages?.length ?? 0;
    let hasAnySuggestions = false;

    for (const [configId, config] of Object.entries(this._suggestionsConfig)) {
      // Check if config applies to this agent
      if (
        config.consumerAgentId !== undefined &&
        config.consumerAgentId !== "*" &&
        config.consumerAgentId !== agentId
      ) {
        continue;
      }

      // Check availability based on message count
      if (!this.shouldShowSuggestions(config, messageCount)) {
        continue;
      }

      const suggestionId = randomUUID();
      (this._slotConfigIds[agentId] ??= {})[suggestionId] = configId;

      if (isDynamicSuggestionsConfig(config)) {
        // Dynamic suggestions need a real agent (provider + consumer messages).
        // Skip when the agent isn't ready yet — `reloadSuggestions` will be
        // called again once it is.
        if (!agent) {
          continue;
        }
        if (!hasAnySuggestions) {
          hasAnySuggestions = true;
          void this.notifySuggestionsStartedLoading(agentId);
        }
        const generated = (this._generated[agentId] ??= {
          threadId: agent.threadId,
          suggestionIds: new Set(),
        });
        generated.suggestionIds.add(suggestionId);
        void this.generateSuggestions(suggestionId, config, agentId);
      } else if (isStaticSuggestionsConfig(config)) {
        this.addStaticSuggestions(suggestionId, config, agentId);
      }
    }
  }

  /**
   * Clear all suggestions for a specific agent
   */
  public clearSuggestions(agentId: string): void {
    const runningAgents = this._runningSuggestions[agentId];
    if (runningAgents) {
      for (const agent of runningAgents) {
        agent.abortRun();
      }
      delete this._runningSuggestions[agentId];
    }
    this._suggestions[agentId] = {};
    delete this._slotConfigIds[agentId];
    delete this._generated[agentId];

    void this.notifySuggestionsChanged(agentId, []);
  }

  /**
   * Drop what was generated for another conversation of `agentId`: once the
   * consumer shows another thread, its in-flight generations are aborted and
   * their suggestions removed, so nothing built from the previous
   * conversation's messages and context reaches the new one. Static
   * suggestions stay. Called when suggestions are read or published and when
   * the agent connects to a thread, since an agent does not announce a
   * thread change itself.
   */
  public syncThread(agentId: string): void {
    const generated = this._generated[agentId];
    if (!generated) return;
    const agent = this.friends.getAgent(agentId);
    if (!agent || agent.threadId === generated.threadId) return;

    delete this._generated[agentId];
    const running = this._runningSuggestions[agentId];
    if (running) {
      for (const run of running) run.abortRun();
      delete this._runningSuggestions[agentId];
    }
    const slots = this._suggestions[agentId];
    if (slots) {
      for (const suggestionId of generated.suggestionIds) {
        delete slots[suggestionId];
      }
    }

    void this.notifySuggestionsChanged(
      agentId,
      Object.values(slots ?? {}).flat(),
      "conversation changed",
    );
    if (running) void this.notifySuggestionsFinishedLoading(agentId);
  }

  /**
   * Get current suggestions for an agent. Returns the same object until the
   * agent's suggestions or loading state change.
   */
  public getSuggestions(agentId: string): CopilotKitCoreGetSuggestionsResult {
    this.syncThread(agentId);
    const parts = Object.values(this._suggestions[agentId] ?? {});
    const isLoading = (this._runningSuggestions[agentId]?.length ?? 0) > 0;
    const cached = this._snapshots.get(agentId);
    const isUnchanged =
      cached !== undefined &&
      cached.result.isLoading === isLoading &&
      cached.parts.length === parts.length &&
      parts.every((part, index) => part === cached.parts[index]);
    if (isUnchanged) return cached.result;

    const result = { suggestions: parts.flat(), isLoading };
    this._snapshots.set(agentId, { parts, result });
    return result;
  }

  /** Abort every running suggestion generation. Called by `CopilotKitCore.dispose`. */
  dispose(): void {
    const runs = Object.values(this._runningSuggestions).flat();
    this._runningSuggestions = {};
    for (const run of runs) {
      run.abortRun();
    }
  }

  /**
   * Generate suggestions by running a provider agent and extracting the
   * `copilotkitSuggest` tool call from its streamed messages.
   *
   * Two transports, one set of mechanics: both seed an agent with the
   * consumer's messages + state and the instruction, then `runAgent` with
   * forced `copilotkitSuggest` tool choice, parsing suggestions as messages
   * stream in via `onMessagesChanged`.
   *
   * - **Stateless** (runtime advertises `suggestions` and transport isn't
   *   `single`): a stock `HttpAgent` pointed at `/agent/:id/suggest`. That
   *   endpoint runs the provider directly and streams AG-UI SSE **without**
   *   persisting a thread, and a plain `HttpAgent` only ever speaks REST SSE —
   *   it never routes through the Intelligence websocket delegate (which would
   *   persist a thread). This is the path that removes the thread flood.
   * - **Fallback** (capability absent → old runtime, or `single` transport):
   *   clone the provider agent and run it client-side, as before.
   *
   * Gated to non-`single` transports because this client only builds the
   * multi-route `/agent/:id/suggest` URL; single-route deployments (not the
   * persisting-thread/Intelligence case) fall through to the clone fallback.
   */
  private async generateSuggestions(
    suggestionId: string,
    config: DynamicSuggestionsConfig,
    consumerAgentId: string,
  ): Promise<void> {
    // The cancellable handle for this generation, removed from the running set
    // in `finally`. `abortRun` flips `aborted` before cancelling the underlying
    // agent so the `catch` can distinguish a deliberate clear/reload from a real
    // failure — some engines (undici, some React Native) reject an aborted run
    // with a non-"AbortError" error that `isAbortError` alone would misclassify.
    let runHandle: AbortableSuggestionRun | undefined = undefined;
    let aborted = false;
    try {
      const friends = this.friends;
      const resolvedProviderAgentId = config.providerAgentId ?? "default";
      const suggestionsProviderAgent = friends.getAgent(
        resolvedProviderAgentId,
      );
      if (!suggestionsProviderAgent) {
        throw new Error(
          `Suggestions provider agent not found: ${resolvedProviderAgentId}`,
        );
      }
      const suggestionsConsumerAgent = friends.getAgent(consumerAgentId);
      if (!suggestionsConsumerAgent) {
        throw new Error(
          `Suggestions consumer agent not found: ${consumerAgentId}`,
        );
      }

      const instructionContent = [
        `Suggest what the user could say next. Provide clear, highly relevant suggestions by calling the \`copilotkitSuggest\` tool.`,
        `Provide at least ${config.minSuggestions ?? 1} and at most ${
          config.maxSuggestions ?? 3
        } suggestions.`,
        `The user has the following tools available: ${JSON.stringify(
          friends.buildFrontendTools(consumerAgentId),
        )}.`,
        ` ${config.instructions}`,
      ].join("\n");

      // Initialize suggestion storage for this agent/suggestion combo
      this._suggestions[consumerAgentId] = {
        ...this._suggestions[consumerAgentId],
        [suggestionId]: [],
      };

      // Deep-clone the consumer's messages + state so the suggestion run sees
      // the same context a real turn would, without sharing mutable references.
      const seededMessages: Message[] = JSON.parse(
        JSON.stringify(suggestionsConsumerAgent.messages),
      );
      // The conversation those messages belong to: its thread-scoped context
      // is the one to send, whatever the consumer shows by the time the
      // request leaves.
      const seededThreadId = suggestionsConsumerAgent.threadId;
      const seededState: unknown = JSON.parse(
        JSON.stringify(suggestionsConsumerAgent.state ?? {}),
      );

      const useStateless =
        this.core.suggestions === true &&
        this.core.runtimeTransport !== "single";

      let suggestionAgent: AbstractAgent;
      // Tracks the stateless HttpAgent (when built) so its headers can be
      // resolved fresh right before the request is sent, without widening
      // `suggestionAgent`'s type below.
      let statelessAgent: HttpAgent | undefined;
      if (useStateless) {
        const suggestUrl = `${this.core.runtimeUrl}/agent/${encodeURIComponent(
          resolvedProviderAgentId,
        )}/suggest`;
        const credentials = this.core.credentials;
        statelessAgent = new HttpAgent({
          agentId: resolvedProviderAgentId,
          url: suggestUrl,
          // `HttpAgentConfig` has no `credentials` field; inject it via a fetch
          // wrapper so cookie-based / self-hosted auth still rides along on the
          // `/suggest` request.
          ...(credentials
            ? {
                fetch: (url: string, requestInit: RequestInit) =>
                  fetch(url, { ...requestInit, credentials }),
              }
            : {}),
        });
        suggestionAgent = statelessAgent;
      } else {
        suggestionAgent = suggestionsProviderAgent.clone();
        // A suggestion run gets a brand-new thread id, so no backend store can
        // fill in history the client withheld. An app-level `messageFilter`
        // trimmed for a persisted conversation would therefore leave the
        // provider with only the tail of the seeded context and generate
        // suggestions about nothing. The seeded messages ARE the context here.
        if (suggestionAgent instanceof ProxiedCopilotRuntimeAgent) {
          suggestionAgent.messageFilter = undefined;
        }
      }

      suggestionAgent.threadId = suggestionId;
      suggestionAgent.setMessages(seededMessages);
      suggestionAgent.setState(seededState);

      runHandle = {
        suggestionId,
        abortRun: () => {
          aborted = true;
          suggestionAgent.abortRun();
        },
      };
      // Registered before the header resolution below (which can await) so
      // `isLoading` flips true in the same tick this generation starts,
      // matching the pre-#1937 timing: a caller inspecting it right after
      // `reloadSuggestions()` must see the run as already in flight.
      this._runningSuggestions[consumerAgentId] = [
        ...(this._runningSuggestions[consumerAgentId] ?? []),
        runHandle,
      ];

      if (statelessAgent) {
        // Resolved fresh (not the last snapshot) so a builder's current
        // token rides along on this stateless request, applied right before
        // the request is sent (#1937).
        statelessAgent.headers = { ...(await this.core.resolveHeaders()) };
      } else {
        // A clone of a plain `HttpAgent` carries the source agent's headers
        // from its last run, so apply fresh ones the way a normal run does.
        // A proxied runtime agent adds core headers at send time instead.
        await this.friends.prepareAgentHeadersForRun(suggestionAgent);
      }

      // `clearSuggestions`/`abortRun` may have run while the header
      // resolution above was in flight. `HttpAgent.runAgent` always installs
      // a fresh `AbortController` for the run it starts, so an abort issued
      // against the (now-discarded) pre-run instance would NOT stop the
      // request below from being sent, and a completed run would write stale
      // suggestions into whatever the current turn has become. `finally`
      // still performs its cleanup on this early return.
      if (aborted) return;
      // The user switched conversations while the headers resolved: these
      // messages are no longer the consumer's, so suggestions built on them
      // would describe a conversation that is not on screen.
      if (suggestionsConsumerAgent.threadId !== seededThreadId) {
        this.syncThread(consumerAgentId);
        return;
      }

      suggestionAgent.addMessage({
        id: suggestionId,
        role: "user",
        content: instructionContent,
      });

      await suggestionAgent.runAgent(
        {
          // The consumer's conversation, not the suggestion agent's own
          // throwaway thread.
          context: friends.getContextForAgent(consumerAgentId, seededThreadId),
          forwardedProps: {
            ...friends.getPropertiesForAgent(consumerAgentId),
            toolChoice: {
              type: "function",
              function: { name: "copilotkitSuggest" },
            },
          },
          tools: [SUGGEST_TOOL],
        },
        {
          onMessagesChanged: ({ messages }) => {
            // The consumer may have moved to another conversation while
            // this one streamed: drop it before anything is published.
            if (suggestionsConsumerAgent.threadId !== seededThreadId) {
              this.syncThread(consumerAgentId);
              return;
            }
            this.extractSuggestions(
              messages,
              suggestionId,
              consumerAgentId,
              true,
            );
          },
        },
      );
    } catch (error) {
      // An abort is expected when suggestions are cleared/reloaded mid-flight;
      // swallow it quietly rather than surfacing it as a failure. `isAbortError`
      // is the primary (name-based) check; `aborted` covers engines that reject
      // an aborted run with a differently-named error (or a `TypeError`).
      if (!isAbortError(error) && !aborted) {
        console.warn("Error generating suggestions:", error);
      }
    } finally {
      // Finalize suggestions by marking them as no longer loading
      this.finalizeSuggestions(suggestionId, consumerAgentId);

      // Remove this run from the running set. `runHandle` may be undefined when
      // generation threw before it was assigned (e.g. provider/consumer agent
      // lookup failed); still perform cleanup so the loading balance holds. If
      // no runs remain for this consumer, emit finished-loading — otherwise a
      // subscriber that saw `started` would hang in the loading state.
      const runningAgents = this._runningSuggestions[consumerAgentId];
      const remaining = runHandle
        ? (runningAgents ?? []).filter((a) => a !== runHandle)
        : (runningAgents ?? []);

      if (remaining.length === 0) {
        delete this._runningSuggestions[consumerAgentId];
        await this.notifySuggestionsFinishedLoading(consumerAgentId);
      } else {
        this._runningSuggestions[consumerAgentId] = remaining;
      }
    }
  }

  /**
   * Finalize suggestions by marking them as no longer loading
   */
  private finalizeSuggestions(
    suggestionId: string,
    consumerAgentId: string,
  ): void {
    // A run can end without another message after the consumer moved to
    // another conversation; its last streamed suggestions go too.
    this.syncThread(consumerAgentId);
    const agentSuggestions = this._suggestions[consumerAgentId];
    const currentSuggestions = agentSuggestions?.[suggestionId];

    if (
      agentSuggestions &&
      currentSuggestions &&
      currentSuggestions.length > 0
    ) {
      // Filter out empty suggestions and mark remaining as no longer loading
      const finalizedSuggestions = currentSuggestions
        .filter(
          (suggestion) => suggestion.title !== "" || suggestion.message !== "",
        )
        .map((suggestion) => ({
          ...suggestion,
          isLoading: false,
        }));

      if (finalizedSuggestions.length > 0) {
        agentSuggestions[suggestionId] = finalizedSuggestions;
      } else {
        delete agentSuggestions[suggestionId];
      }

      // Get all aggregated suggestions for this agent
      const allSuggestions = Object.values(
        this._suggestions[consumerAgentId] ?? {},
      ).flat();

      void this.notifySuggestionsChanged(
        consumerAgentId,
        allSuggestions,
        "finalized",
      );
    }
  }

  /**
   * Extract suggestions from messages (called during streaming)
   */
  extractSuggestions(
    messages: readonly Message[],
    suggestionId: string,
    consumerAgentId: string,
    isRunning: boolean,
  ): void {
    const idx = messages.findIndex((message) => message.id === suggestionId);
    if (idx == -1) {
      return;
    }

    const suggestions: Suggestion[] = [];
    const newMessages = messages.slice(idx + 1);

    for (const message of newMessages) {
      if (message.role === "assistant" && message.toolCalls) {
        for (const toolCall of message.toolCalls) {
          if (toolCall.function.name === "copilotkitSuggest") {
            // Join all argument chunks into a single string for parsing
            // arguments can be either a string or an array of strings
            const fullArgs = Array.isArray(toolCall.function.arguments)
              ? toolCall.function.arguments.join("")
              : toolCall.function.arguments;
            const parsed = partialJSONParse(fullArgs);
            if (
              parsed &&
              typeof parsed === "object" &&
              "suggestions" in parsed
            ) {
              const parsedSuggestions = (parsed as any).suggestions;
              if (Array.isArray(parsedSuggestions)) {
                for (const item of parsedSuggestions) {
                  if (item && typeof item === "object" && "title" in item) {
                    suggestions.push({
                      title: item.title ?? "",
                      message: item.message ?? "",
                      // Defaults to false; only the trailing item is flipped to
                      // true below, and only while a streaming run is in flight.
                      isLoading: false,
                    });
                  }
                }
              }
            }
          }
        }
      }
    }

    // Set isLoading for the last suggestion if still running
    if (isRunning && suggestions.length > 0) {
      suggestions[suggestions.length - 1]!.isLoading = true;
    }

    // Only a generation whose slot still exists publishes: `clearSuggestions`,
    // a reload or a conversation change removes it, and a late result from
    // the previous generation must not land among the new ones.
    const agentSuggestions = this._suggestions[consumerAgentId];
    if (agentSuggestions && Object.hasOwn(agentSuggestions, suggestionId)) {
      agentSuggestions[suggestionId] = suggestions;

      // Get all aggregated suggestions for this agent
      const allSuggestions = Object.values(
        this._suggestions[consumerAgentId] ?? {},
      ).flat();

      void this.notifySuggestionsChanged(
        consumerAgentId,
        allSuggestions,
        "suggestions changed",
      );
    }
  }

  /**
   * Notify subscribers of suggestions config changes
   */
  private async notifySuggestionsConfigChanged(): Promise<void> {
    await this.friends.notifySubscribers(
      (subscriber) =>
        subscriber.onSuggestionsConfigChanged?.({
          copilotkit: this.core,
          suggestionsConfig: this._suggestionsConfig,
        }),
      "Subscriber onSuggestionsConfigChanged error:",
    );
  }

  /**
   * Notify subscribers of suggestions changes
   */
  private async notifySuggestionsChanged(
    agentId: string,
    suggestions: Suggestion[],
    context: string = "",
  ): Promise<void> {
    await this.friends.notifySubscribers(
      (subscriber) =>
        subscriber.onSuggestionsChanged?.({
          copilotkit: this.core,
          agentId,
          suggestions,
        }),
      `Subscriber onSuggestionsChanged error: ${context}`,
    );
  }

  /**
   * Notify subscribers that suggestions started loading
   */
  private async notifySuggestionsStartedLoading(
    agentId: string,
  ): Promise<void> {
    await this.friends.notifySubscribers(
      (subscriber) =>
        subscriber.onSuggestionsStartedLoading?.({
          copilotkit: this.core,
          agentId,
        }),
      "Subscriber onSuggestionsStartedLoading error:",
    );
  }

  /**
   * Notify subscribers that suggestions finished loading
   */
  private async notifySuggestionsFinishedLoading(
    agentId: string,
  ): Promise<void> {
    await this.friends.notifySubscribers(
      (subscriber) =>
        subscriber.onSuggestionsFinishedLoading?.({
          copilotkit: this.core,
          agentId,
        }),
      "Subscriber onSuggestionsFinishedLoading error:",
    );
  }

  /**
   * Check if suggestions should be shown based on availability and message count
   */
  private shouldShowSuggestions(
    config: SuggestionsConfig,
    messageCount: number,
  ): boolean {
    const availability = config.available;

    // Default behavior if no availability specified
    if (!availability) {
      if (isDynamicSuggestionsConfig(config)) {
        return messageCount > 0; // Default: after-first-message
      } else {
        return messageCount === 0; // Default: before-first-message
      }
    }

    switch (availability) {
      case "disabled":
        return false;
      case "before-first-message":
        return messageCount === 0;
      case "after-first-message":
        return messageCount > 0;
      case "always":
        return true;
      default:
        return false;
    }
  }

  /**
   * Add static suggestions directly without AI generation
   */
  private addStaticSuggestions(
    suggestionId: string,
    config: StaticSuggestionsConfig,
    consumerAgentId: string,
  ): void {
    // Mark all as not loading since they're static
    const suggestions = config.suggestions.map((s) => ({
      ...s,
      isLoading: false,
    }));

    // Store suggestions
    this._suggestions[consumerAgentId] = {
      ...this._suggestions[consumerAgentId],
      [suggestionId]: suggestions,
    };

    // Notify subscribers
    const allSuggestions = Object.values(
      this._suggestions[consumerAgentId] ?? {},
    ).flat();

    void this.notifySuggestionsChanged(
      consumerAgentId,
      allSuggestions,
      "static suggestions added",
    );
  }
}

/**
 * Detects an `AbortController`-driven cancellation so the stateless path can
 * treat it as an expected (non-error) outcome on clear/reload.
 */
export function isAbortError(error: unknown): boolean {
  // Detect purely by name: a `DOMException` is NOT `instanceof Error` in Safari
  // and older engines, so gating on `instanceof Error` would misclassify a real
  // user abort as a failure in the browser (this package runs client-side).
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

/**
 * Type guard for dynamic suggestions config
 */
function isDynamicSuggestionsConfig(
  config: SuggestionsConfig,
): config is DynamicSuggestionsConfig {
  return "instructions" in config;
}

/**
 * Type guard for static suggestions config
 */
function isStaticSuggestionsConfig(
  config: SuggestionsConfig,
): config is StaticSuggestionsConfig {
  return "suggestions" in config;
}

/**
 * The tool definition for AI-generated suggestions
 */
const SUGGEST_TOOL: Tool = {
  name: "copilotkitSuggest",
  description: "Suggest what the user could say next",
  parameters: {
    type: "object",
    properties: {
      suggestions: {
        type: "array",
        description: "List of suggestions shown to the user as buttons.",
        items: {
          type: "object",
          properties: {
            title: {
              type: "string",
              description:
                "The title of the suggestion. This is shown as a button and should be short.",
            },
            message: {
              type: "string",
              description:
                "The message to send when the suggestion is clicked. This should be a clear, complete sentence " +
                "and will be sent as an instruction to the AI.",
            },
          },
          required: ["title", "message"],
        },
      },
    },
    required: ["suggestions"],
  },
};

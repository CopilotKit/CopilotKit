/**
 * Slack assistant-pane wiring — the SOLE owner of pane (`assistant_thread_*`)
 * events. Bridges Bolt's `Assistant` middleware to the engine `IngressSink`.
 *
 * Flow:
 *   - `assistant_thread_started` → apply the adapter's STATIC defaults first
 *     (greeting + suggested prompts), then emit `sink.onThreadStarted` so
 *     `bot.onThreadStarted` handlers layer on top (never race the defaults).
 *     Records the pane thread so the message listener's guard can skip it.
 *   - a user message in the pane → exactly ONE `sink.onTurn`, scoped to the
 *     pane thread's `ts` (`channelId::threadTs`, NOT the flat DM scope), with a
 *     threaded reply target carrying `recipientUserId` (native streaming needs
 *     it). First message + `title: "auto"` → `assistant.threads.setTitle`.
 *   - `assistant_thread_context_changed` → persisted via Bolt's default
 *     thread-context store (stored for a later release; not yet fed to the agent).
 *
 * Pane messages arrive as threaded `message.im` events. Bolt's `Assistant`
 * runs as global middleware and claims EVERY threaded DM without a subtype
 * (not only pane threads) without calling next(), so the ordinary
 * `app.message` listener never sees them. In multi-workspace mode the
 * user-token turn rule is therefore applied here too: a threaded DM the app
 * sees only through a person's user token (e.g. a DM between two people)
 * never becomes a turn. `attachSlackListener` still receives the
 * `isAssistantThread` predicate as a defensive no-double-delivery guard.
 */
import { Assistant } from "@slack/bolt";
import type { App } from "@slack/bolt";
import type {
  IngressIdentityContext,
  IngressSink,
  ProviderActor,
} from "@copilotkit/channels-core";
import { conversationKeyOf } from "./interaction.js";
import { authorizationVerdict, isBotPartyToEvent } from "./slack-listener.js";
import type {
  AuthorizationSources,
  ListAuthorizations,
} from "./slack-listener.js";
import type { SlackAssistantOptions, SlackWorkspaceRef } from "./types.js";
import { resolveWorkspace } from "./workspaces.js";
import type { SlackWorkspaceContext } from "./workspaces.js";

export interface AttachAssistantConfig {
  app: App;
  /** The engine sink — pane events are delivered straight to it. */
  sink: IngressSink;
  /** Static pane behavior (greeting / prompts / title). */
  opts: SlackAssistantOptions;
  identityContext: (input: {
    conversationKey: string;
    conversationKind: string;
    trigger: string;
    eventId?: string;
    actor: ProviderActor;
    raw: unknown;
    workspace?: SlackWorkspaceRef;
  }) => IngressIdentityContext;
  /**
   * Scope pane conversation keys by workspace (`<teamId>:` prefix) and carry
   * `teamId` / `enterpriseId` / `isEnterpriseInstall` on the reply target.
   * Default false (today's single-workspace keys).
   */
  multiWorkspace?: boolean;
  /**
   * Every authorization of an event (needs an app-level token). Multi-workspace
   * mode uses it when a threaded DM's inline authorization is a person's user
   * token; without it such a message is dropped.
   */
  listAuthorizations?: ListAuthorizations;
}

export interface AssistantHandle {
  /** True if `(channel, threadTs)` is a known assistant-pane thread. */
  isAssistantThread: (channel: string, threadTs: string) => boolean;
}

/** Register the Bolt `Assistant` middleware and bridge it to the engine sink. */
export function attachAssistant(cfg: AttachAssistantConfig): AssistantHandle {
  const {
    app,
    sink,
    opts,
    identityContext,
    multiWorkspace = false,
    listAuthorizations,
  } = cfg;

  // Workspace of the event (shared rule: Bolt's resolved installation first,
  // payload fallbacks). Empty when multi-workspace is off so keys and targets
  // stay byte-for-byte today's.
  const workspaceOf = (args: unknown): SlackWorkspaceRef => {
    if (!multiWorkspace) return {};
    const a = args as { body?: unknown; context?: SlackWorkspaceContext };
    return resolveWorkspace(a.body, a.context);
  };

  // Pane threads seen this process (channelId::threadTs). Populated on
  // thread_started and (defensively, after a restart) on the first message.
  const assistantThreads = new Set<string>();
  // Threads we've already auto-titled, so only the FIRST user message titles.
  const titled = new Set<string>();

  const titleAuto = opts.title !== false; // default "auto"

  const assistant = new Assistant({
    threadStarted: async (args) => {
      const { event, say, setSuggestedPrompts } = args;
      const ws = workspaceOf(args);
      const at = (event as { assistant_thread?: AssistantThreadMeta })
        .assistant_thread;
      if (!at?.channel_id || !at.thread_ts) return;
      const channelId = at.channel_id;
      const threadTs = at.thread_ts;
      assistantThreads.add(threadKey(channelId, threadTs));

      // ── Static defaults first (greeting + prompts). Degrade, never throw. ──
      if (opts.greeting) {
        try {
          await say(opts.greeting);
        } catch (err) {
          console.error("[slack-assistant] greeting failed:", err);
        }
      }
      if (opts.suggestedPrompts && opts.suggestedPrompts.length > 0) {
        try {
          await setSuggestedPrompts({
            prompts: opts.suggestedPrompts.map((p) => ({
              title: p.title,
              message: p.message,
            })) as [
              { title: string; message: string },
              ...{ title: string; message: string }[],
            ],
          });
        } catch (err) {
          console.error("[slack-assistant] setSuggestedPrompts failed:", err);
        }
      }

      // ── Then hand off to the engine (onThreadStarted handlers layer on top). ──
      const actor = at.user_id
        ? { id: at.user_id, kind: "human" as const }
        : { id: "", kind: "unknown" as const };
      const conversationKey = conversationKeyOf(
        { channelId, scope: threadTs },
        ws.teamId,
      );
      await sink.onThreadStarted({
        conversationKey,
        replyTarget: {
          channel: channelId,
          threadTs,
          recipientUserId: at.user_id,
          ...workspaceIds(ws),
        },
        actor,
        identityContext: identityContext({
          conversationKey,
          conversationKind: "assistant_thread",
          trigger: "thread-start",
          eventId: threadTs,
          actor,
          raw: { channelId, threadTs },
          ...(multiWorkspace ? { workspace: ws } : {}),
        }),
        platform: "slack",
      });
    },

    userMessage: async (args) => {
      const { message, setTitle } = args;
      const m = message as {
        channel?: string;
        channel_type?: string;
        thread_ts?: string;
        ts?: string;
        text?: string;
        user?: string;
      };
      // Pane messages are always threaded; ignore anything without a thread.
      if (!m.channel || !m.thread_ts) return;

      // Multi-workspace turn rule (same as the message listener): Bolt hands
      // this middleware every threaded DM, including ones the app sees only
      // through a person's user token. Those never start a turn, set a title
      // or mark a pane thread.
      if (multiWorkspace) {
        const a = args as unknown as {
          body?: AuthorizationSources["body"];
          context?: AuthorizationSources["context"];
        };
        const sources: AuthorizationSources = {
          body: a.body,
          context: a.context,
          channelType: m.channel_type,
        };
        const verdict = authorizationVerdict(sources);
        if (verdict === "deny") return;
        if (
          verdict === "lookup" &&
          !(await isBotPartyToEvent(
            listAuthorizations,
            sources,
            "assistant message",
          ))
        )
          return;
      }

      const ws = workspaceOf(args);
      const channelId = m.channel;
      const threadTs = m.thread_ts;
      const key = conversationKeyOf({ channelId, scope: threadTs }, ws.teamId);
      assistantThreads.add(threadKey(channelId, threadTs)); // defensive (post-restart)

      const text = (m.text ?? "").trim();

      // Auto-title from the first user message.
      if (titleAuto && !titled.has(key)) {
        titled.add(key);
        const title = text.replace(/\s+/g, " ").slice(0, 80);
        if (title) {
          try {
            await setTitle(title);
          } catch (err) {
            console.error("[slack-assistant] setTitle failed:", err);
          }
        }
      }

      await sink.onTurn({
        conversationKey: key,
        replyTarget: {
          channel: channelId,
          threadTs,
          recipientUserId: m.user,
          ...workspaceIds(ws),
        },
        userText: text,
        operation: {
          kind: "created",
          logicalMessageId: m.ts ?? threadTs,
          revisionId: m.ts ?? threadTs,
          mentioned: false,
        },
        actor: m.user
          ? { id: m.user, kind: "human" as const }
          : { id: "", kind: "unknown" as const },
        identityContext: identityContext({
          conversationKey: key,
          conversationKind: "assistant_thread",
          trigger: "message",
          eventId: m.ts,
          actor: m.user
            ? { id: m.user, kind: "human" }
            : { id: "", kind: "unknown" },
          raw: { channelId, threadTs, messageTs: m.ts },
          ...(multiWorkspace ? { workspace: ws } : {}),
        }),
        platform: "slack",
      });
    },

    threadContextChanged: async ({ saveThreadContext }) => {
      // Persist via Bolt's default thread-context store. Stored for a later
      // release; not yet consumed by the agent.
      try {
        await saveThreadContext();
      } catch (err) {
        console.error("[slack-assistant] saveThreadContext failed:", err);
      }
    },
  });

  app.assistant(assistant);

  return {
    isAssistantThread: (channel, threadTs) =>
      assistantThreads.has(threadKey(channel, threadTs)),
  };
}

interface WorkspaceIds {
  teamId?: string;
  enterpriseId?: string;
  isEnterpriseInstall?: boolean;
}

/** Team / enterprise / org-wide flag only: what keys and reply targets carry. */
function workspaceIds(ws: SlackWorkspaceRef): WorkspaceIds {
  return {
    ...(ws.teamId ? { teamId: ws.teamId } : {}),
    ...(ws.enterpriseId ? { enterpriseId: ws.enterpriseId } : {}),
    ...(ws.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
  };
}

interface AssistantThreadMeta {
  user_id?: string;
  channel_id?: string;
  thread_ts?: string;
  context?: Record<string, unknown>;
}

const threadKey = (channel: string, threadTs: string): string =>
  `${channel}::${threadTs}`;

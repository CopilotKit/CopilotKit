import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import type { SlackConversationStore } from "./conversation-store.js";
import type {
  IncomingTurn,
  ResolvedSlackRespondToOptions,
  SlackWorkspaceRef,
} from "./types.js";
import { DEFAULT_SLACK_RESPOND_TO_OPTIONS, DM_SCOPE } from "./types.js";
import { describeSlackError, resolveWorkspace } from "./workspaces.js";
import {
  deriveEventId,
  normalizeSlackEvent,
  stripMentions,
} from "./ingress-normalize.js";

/**
 * Handler the listener calls when a Slack event maps to a usable turn.
 * The listener doesn't know what happens next — it just hands off.
 */
export type TurnHandler = (
  turn: IncomingTurn,
  client: WebClient,
) => Promise<void> | void;

/** A normalized slash-command invocation the listener hands off. */
export interface SlackCommand {
  /** Command name as Slack sent it, including the leading slash (e.g. "/triage"). */
  command: string;
  /** The argument string after the command. */
  text: string;
  conversation: { channelId: string; scope: string };
  replyTarget: { channel: string };
  senderUserId?: string;
  /** Opaque platform trigger for opening a modal (Slack `trigger_id`). */
  triggerId?: string;
  /**
   * Stable per-invocation id for inbound idempotency. Slash commands carry no
   * Events API `event_id`, so this is derived from
   * `${command}:${user_id}:${trigger_id}` — the closest stable-per-click value
   * Slack provides.
   */
  eventId?: string;
  /** Workspace and bot identity of the invocation. */
  workspace?: SlackWorkspaceRef;
}

export type CommandHandler = (
  command: SlackCommand,
  client: WebClient,
) => Promise<void> | void;

export interface ListenerConfig {
  app: App;
  /** Conversation store — used to check whether a thread-reply is "ours". */
  store: SlackConversationStore;
  /** Bot user id, used to filter out our own messages (loop guard). */
  botUserId: string | undefined;
  /** Native bot id, used when Slack omits the bot user id on our own output. */
  botId?: string;
  /** Native app id, used when Slack identifies our own output by app only. */
  appId?: string;
  /** Resolved response-routing policy for Slack ingress. */
  respondTo?: ResolvedSlackRespondToOptions;
  /** Where each accepted turn is dispatched. */
  onTurn: TurnHandler;
  /** Where each slash command is dispatched. */
  onCommand: CommandHandler;
  /**
   * True if `(channel, threadTs)` is an assistant-pane thread (owned by the
   * Assistant middleware). When provided, threaded `message.im` events for
   * those threads are skipped here so each pane message becomes exactly one
   * turn. Absent (or returning false) → messages flow as shipped.
   */
  isAssistantThread?: (channel: string, threadTs: string) => boolean;
  /**
   * True when one app serves several workspaces. Loop-guard and mention
   * identity (bot user id, bot id, app id) is then read per event from Bolt's
   * context instead of the configured values.
   */
  multiWorkspace?: boolean;
  /**
   * Every authorization of an event (`apps.event.authorizations.list`),
   * available when an app-level token is configured. Multi-workspace mode
   * uses it to check whether this bot is party to an event whose single
   * inline authorization is a person's user token.
   */
  listAuthorizations?: ListAuthorizations;
}

/** Every authorization of an event (`apps.event.authorizations.list`). */
export type ListAuthorizations = (
  eventContext: string,
) => Promise<ReadonlyArray<{ userId?: string; isBot: boolean }>>;

/** Where the multi-workspace turn rule reads an event's authorizations. */
export interface AuthorizationSources {
  body?: {
    authorizations?: Array<{ is_bot?: boolean; user_id?: string }>;
    event_context?: string;
    team_id?: string;
  };
  context?: { botUserId?: string };
  channelType?: string;
}

/**
 * Multi-workspace turn rule, first pass (no network). Slack inlines at most
 * one authorization per event and may pick a person's user token even when
 * the bot is party to the event too:
 *   - "allow": the inline authorization is this bot's (a DM must belong to
 *     this bot);
 *   - "deny": a DM whose inline authorization is not this bot's, or a user
 *     authorization while the installation has no bot user;
 *   - "lookup": the inline authorization is a person's — decide with the full
 *     authorization list (see `isBotPartyToEvent`).
 * Shared by the message listener and the assistant-pane middleware, which
 * claims threaded DMs before the listener sees them.
 */
export function authorizationVerdict({
  body,
  context,
  channelType,
}: AuthorizationSources): "allow" | "deny" | "lookup" {
  const botUserId = context?.botUserId;
  const auth = body?.authorizations?.[0];
  if (auth?.is_bot !== true) return botUserId ? "lookup" : "deny";
  if (channelType === "im")
    return botUserId !== undefined && auth.user_id === botUserId
      ? "allow"
      : "deny";
  return "allow";
}

/**
 * Second pass for a "lookup" verdict: the event becomes a turn only if this
 * bot's own authorization is among the event's authorizations, i.e. Slack
 * would have delivered it to the bot. Without an app-level token the list is
 * unavailable and the event is dropped, so an event that reached the app only
 * through a person's user token (e.g. a DM between two people) never becomes
 * a turn.
 */
export async function isBotPartyToEvent(
  listAuthorizations: ListAuthorizations | undefined,
  { body, context }: AuthorizationSources,
  eventType: string,
): Promise<boolean> {
  const botUserId = context?.botUserId;
  const eventContext = body?.event_context;
  const drop = (reason: string): false => {
    console.debug(
      `[slack-listener] dropped ${eventType} in team ${body?.team_id ?? "?"}: ${reason}`,
    );
    return false;
  };
  if (!listAuthorizations)
    return drop("delivered via a user authorization; no app token to verify");
  if (!eventContext) return drop("delivered via a user authorization");
  try {
    const all = await listAuthorizations(eventContext);
    return all.some((a) => a.isBot && a.userId === botUserId)
      ? true
      : drop("bot is not party to the event");
  } catch (err) {
    return drop(`authorization lookup failed (${describeSlackError(err)})`);
  }
}

/**
 * Attach Slack event handlers to a Bolt app. After this returns, the listener
 * is the sole writer of IncomingTurn events — anything downstream sees a
 * stream of cleanly-normalised turns regardless of which Slack event fired.
 *
 * Triggers:
 *   1. @mention in a channel/thread → start or continue a conversation.
 *   2. DM to the bot                → reply flat in the DM.
 *   3. Plain reply in a tracked thread when explicitly configured.
 *
 * Filters out:
 *   - `subtype` events (edits, joins, channel_renames, …)
 *   - bot messages (any `bot_id`, including our own posts)
 *   - top-level channel chatter we weren't @-mentioned in
 *   - the `message.channels` event that arrives alongside every `app_mention`
 *     (we recognise it by the presence of `<@botUserId>` in the text)
 */
export function attachSlackListener(config: ListenerConfig): void {
  const { app, onTurn, onCommand } = config;
  const respondTo = config.respondTo ?? DEFAULT_SLACK_RESPOND_TO_OPTIONS;

  // ── Slash commands ──────────────────────────────────────────────────
  // Forward EVERY registered slash command to the engine, which routes it
  // to the matching `bot.onCommand` handler (and ignores unregistered ones).
  // We ack immediately (Slack's 3s deadline) and hand off; the handler does
  // the slow work. Slack only delivers commands declared in the app config,
  // so the `/.*/ ` matcher just catches whatever Slack sends.
  // The command's args aren't posted to the channel, so we synthesise a
  // stable per-(user) scope, letting a user re-run a command and continue
  // the same conversation.
  app.command(/.*/, async ({ command, ack, client, context, body }) => {
    await ack();
    await onCommand(
      {
        command: command.command,
        text: (command.text ?? "").trim(),
        conversation: {
          channelId: command.channel_id,
          scope: `slash::${command.user_id}`,
        },
        replyTarget: { channel: command.channel_id },
        senderUserId: command.user_id,
        triggerId: command.trigger_id,
        // Slash commands carry no Events API event_id; trigger_id is the most
        // stable per-invocation value Slack provides.
        eventId: command.trigger_id
          ? `${command.command}:${command.user_id}:${command.trigger_id}`
          : undefined,
        workspace: resolveWorkspace(body ?? command, context),
      },
      client,
    );
  });

  app.event("app_mention", async ({ event, body, client, context }) => {
    if (respondTo.appMentions === false) return;
    // `app_mention` is a bot-scope event: Slack sends it only when this app's
    // bot user is mentioned, so it is never a user-token-only event. The
    // inline authorization may still name a person, so only require that
    // Bolt resolved a bot installation for the workspace.
    if (config.multiWorkspace && !context.botUserId) {
      console.debug(
        `[slack-listener] dropped app_mention in team ${context.teamId ?? "?"}: no bot installation`,
      );
      return;
    }

    const threadTs = event.thread_ts ?? event.ts;
    const userText = stripMentions(event.text ?? "");
    const hasFiles =
      Array.isArray((event as { files?: unknown[] }).files) &&
      (event as { files: unknown[] }).files.length > 0;
    // Fire on a mention with an attachment even if the only text is the
    // mention itself (e.g. "@bot" + a CSV). The store reads the file.
    if (!userText && !hasFiles) return;
    await onTurn(
      {
        conversation: { channelId: event.channel, scope: threadTs },
        replyTarget:
          respondTo.appMentions.reply === "thread"
            ? { channel: event.channel, threadTs }
            : { channel: event.channel },
        userText,
        operation: {
          kind: "created",
          logicalMessageId: event.ts,
          revisionId: event.event_ts ?? event.ts,
          mentioned: true,
        },
        senderUserId: event.user,
        eventId: deriveEventId(
          body,
          event as { client_msg_id?: string; ts?: string },
          event.channel,
        ),
        workspace: resolveWorkspace(body, context),
      },
      client,
    );
  });

  app.message(async ({ message, body, client, context }) => {
    const authSources: AuthorizationSources = {
      body: body as AuthorizationSources["body"],
      context,
      channelType: (message as { channel_type?: string }).channel_type,
    };
    const verdict = config.multiWorkspace
      ? authorizationVerdict(authSources)
      : "allow";
    if (verdict === "deny") return;
    const workspace = resolveWorkspace(body, context);
    const normalized = normalizeSlackEvent(
      {
        event_id: (body as { event_id?: string } | undefined)?.event_id,
        event: {
          type: "message",
          ...(message as unknown as Record<string, unknown>),
        },
      },
      config.multiWorkspace
        ? {
            botUserId: workspace.botUserId,
            botId: workspace.botId,
            appId: workspace.appId,
          }
        : {
            botUserId: config.botUserId,
            botId: config.botId,
            appId: config.appId,
          },
    );
    if (!normalized || normalized.kind !== "turn") return;
    const isDM = normalized.source === "direct_message";

    // Defensive: under Bolt the Assistant middleware (registered as global
    // middleware) claims every threaded DM without a subtype and never calls
    // next(), so pane messages normally never reach this listener — the
    // multi-workspace turn rule is applied there too (see assistant.ts). This
    // per-thread skip only guards against double delivery if one ever does.
    // Gated per-THREAD, never per-config: with the Assistant disabled, ordinary
    // threaded DMs keep flowing here.
    if (
      isDM &&
      normalized.threadTs &&
      config.isAssistantThread?.(normalized.channel, normalized.threadTs)
    )
      return;

    // Deferred until the message is known to be a turn, so ordinary chatter
    // never costs an authorization lookup.
    if (
      verdict === "lookup" &&
      !(await isBotPartyToEvent(
        config.listAuthorizations,
        authSources,
        "message",
      ))
    )
      return;

    if (isDM) {
      const dmScope = normalized.threadTs ?? DM_SCOPE;
      await onTurn(
        {
          conversation: { channelId: normalized.channel, scope: dmScope },
          // Flat DM reply (no threadTs); carry the inbound ts so the renderer
          // can anchor the native "is thinking…" status to a thread.
          replyTarget: {
            channel: normalized.channel,
            ...(normalized.threadTs
              ? { threadTs: normalized.threadTs }
              : { statusTs: normalized.ts }),
          },
          userText: normalized.userText,
          operation: normalized.operation,
          senderUserId: normalized.senderUserId,
          eventId: normalized.eventId,
          workspace,
        },
        client,
      );
      return;
    }

    await onTurn(
      {
        conversation: {
          channelId: normalized.channel,
          scope: normalized.threadTs ?? normalized.operation.logicalMessageId,
        },
        replyTarget: {
          channel: normalized.channel,
          threadTs:
            normalized.threadTs ?? normalized.operation.logicalMessageId,
        },
        userText: normalized.userText,
        operation: normalized.operation,
        senderUserId: normalized.senderUserId,
        eventId: normalized.eventId,
        workspace,
      },
      client,
    );
  });
}

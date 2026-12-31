# @copilotkit/channels-slack

The **Slack `PlatformAdapter`** for [`@copilotkit/channels`](../channels). It connects a
Slack workspace to any AG-UI agent: ingress via Bolt (Socket Mode), egress as
Block Kit rendered from the `@copilotkit/channels-ui` JSX vocabulary, plus text
streaming, opaque-id interactions, and HITL.

You write your UI as JSX once (`@copilotkit/channels-ui`) and drive the bot with
`@copilotkit/channels`; this package is the only one that talks to Slack.

The adapter keeps its own Slack credentials (`botToken` / `appToken`) — in the
managed path the Channel runs inside a CopilotKit Intelligence-configured
`CopilotRuntime` (free plan available), which starts and owns the channel's
lifecycle. Building and operating your own channel runner on the SDK primitives
is also a supported path.

## Managed Channels: the alternative to holding your own credentials

This adapter is the **self-hosted** path: your process holds the Slack credentials, runs the Slack ingress, and talks to Slack directly.

**Managed Intelligence Channels** is the alternative. Intelligence owns the provider edge — signed ingress, egress, and encrypted credential storage — so your process holds no Slack credentials and exposes no public Slack endpoint. You also get durable threads, the Channels dashboard with per-Channel health and transcripts, and guided provider setup from either the browser wizard or the CLI:

```bash
npx copilotkit channels add support
```

Your bot code is otherwise identical — the agent, tools, context, commands, and turn handlers do not change. Only the transport does. See `examples/slack/app/managed.ts` for the same bot wired both ways, and the **copilotkit-channels** skill for the runtime wiring.

This self-hosted adapter remains fully supported. Choose it when you want the provider connection inside your own infrastructure.

## Install

```sh
pnpm add @copilotkit/channels-slack @copilotkit/channels @copilotkit/channels-ui
```

## Quickstart

```ts
import { HttpAgent } from "@ag-ui/client";
import { createChannel } from "@copilotkit/channels";
import {
  slack,
  defaultSlackTools,
  defaultSlackContext,
} from "@copilotkit/channels-slack";
import { CopilotRuntime, CopilotKitIntelligence } from "@copilotkit/runtime/v2";
import { createCopilotNodeListener } from "@copilotkit/runtime/v2/node";

// Your AG-UI agent. `thread.runAgent()` runs this one.
const agent = new HttpAgent({ url: process.env.AGENT_URL! });

const bot = createChannel({
  name: "support-bot", // project-unique Intelligence Channel name
  identifyUser: "platform", // provider + workspace + human Slack user
  adapters: [
    slack({
      botToken: process.env.SLACK_BOT_TOKEN!, // xoxb-…
      appToken: process.env.SLACK_APP_TOKEN!, // xapp-… (Socket Mode)
    }),
  ],
  agent, // or a factory: (threadId) => new HttpAgent({ ... })
  tools: [...defaultSlackTools, ...appTools], // lookup_slack_user + your tools
  context: [...defaultSlackContext, ...appContext], // tagging/mrkdwn/thread guidance
});

bot.onMention(async ({ thread }) => {
  await thread.runAgent();
});

// The runtime owns the channel's lifecycle — there is no `bot.start()`.
const runtime = new CopilotRuntime({
  // Optional: the agents your CopilotKit frontends call. The Channel does not
  // use them; it runs the `agent` passed to `createChannel`.
  agents: { default: agent },
  intelligence: new CopilotKitIntelligence({
    // apiUrl and wsUrl default to cloud-hosted CopilotKit Intelligence — override
    // both together only for a self-hosted deployment.
    apiKey: process.env.CPK_INTELLIGENCE_API_KEY!, // free tier available
  }),
  channels: [bot],
});

// Creating the listener starts the Channel's connection.
const listener = createCopilotNodeListener({ runtime });
// Optional: await that activation so a broken config fails startup loudly.
await listener.channels.ready(); // listener.channels.stop() tears it down
```

`slack(opts)` returns a `SlackAdapter`. By default it runs in **Socket Mode**
(`ingress: "socket"`) — outbound WebSocket only, no public URL needed.
`ingress: "server"` runs Bolt's own HTTP server on `port` and needs
`signingSecret`. `ingress: "handler"` gives you a handler to mount on your own
server (see [Hosting the adapter in your app](#hosting-the-adapter-in-your-app)).
`socketMode: false` also selects `"server"`. If you pass both
`ingress` and `socketMode`, they must agree. The Slack
listener pre-filters ingress to the turns the bot should answer. By default,
DMs are conversational, app mentions respond in-thread, and plain replies in
channel/private-channel threads require another app mention.

### Required env

| Var               | Token   | Purpose                          |
| ----------------- | ------- | -------------------------------- |
| `SLACK_BOT_TOKEN` | `xoxb-` | Bot token for the Web API.       |
| `SLACK_APP_TOKEN` | `xapp-` | App-level token for Socket Mode. |

## Response routing

Use `respondTo` to choose which Slack message events become `onMention` turns:

| Surface                                 | Default behavior        | Option                                                |
| --------------------------------------- | ----------------------- | ----------------------------------------------------- |
| Direct messages (`message.im`)          | Respond                 | `respondTo.directMessages`                            |
| App mentions (`app_mention`)            | Respond in-thread       | `respondTo.appMentions` / `appMentions.reply`         |
| Plain channel/private-channel replies   | Ignore unless mentioned | `respondTo.threadReplies: "afterBotReply"` for legacy |
| Assistant pane                          | Separate default-on API | `assistant`; not controlled by `respondTo`            |
| Slash commands, reactions, interactions | Explicit trigger paths  | Not controlled by `respondTo`                         |

```ts
// Default routing made explicit.
slack({
  botToken,
  appToken,
  respondTo: {
    directMessages: true,
    appMentions: { reply: "thread" },
    threadReplies: "mentionsOnly",
  },
});
```

```ts
// Legacy owned-thread continuation.
slack({
  botToken,
  appToken,
  respondTo: {
    threadReplies: "afterBotReply",
  },
});
```

For the default mention-only thread behavior, subscribe to `app_mention` and
`message.im` events. Add `message.channels` and `message.groups` only when you
enable `respondTo.threadReplies: "afterBotReply"` and want Slack to deliver
plain channel/private-channel thread replies.

## What it provides

### JSX → Block Kit rendering

`renderSlackMessage(ir)` / `renderBlockKit(ir)` translate the
`@copilotkit/channels-ui` vocabulary to Block Kit: `Message → blocks`,
`Header → header`, `Section → section (mrkdwn)`, `Markdown → markdownToMrkdwn`,
`Field(s) → section.fields`, `Context → context`, `Actions → actions`,
`Button → button (action_id = minted opaque id)`, `Select → static_select`,
`Input → plain_text_input`, `Image → image`, `Divider → divider`.

### Native Slack JSX

Use `Slack.Block`, `Slack.Element`, and `Slack.Object` when a message needs a
Block Kit feature that the portable JSX set does not expose. Field names keep
Slack's JSON casing. Event props become opaque `action_id` values; object
`value` props are JSON encoded and restored on interaction.

```tsx
import { Slack } from "@copilotkit/channels-slack";

await thread.post(
  <Slack.Block.Section
    text={<Slack.Object.MarkdownText text="*Deploy ready*" />}
    accessory={
      <Slack.Element.Button
        key="approve"
        text={<Slack.Object.PlainText text="Approve" />}
        value={{ decision: "approve" }}
        onClick={({ action }) => approve(action.value)}
      />
    }
  />,
);
```

Native trees reject wrong-provider nodes, missing required fields, invalid
top-level elements, and messages over Slack's 50-block limit. `Slack.Raw`
accepts a reviewed Block Kit object but does not bind callbacks. Direct Slack
and managed Slack use the same serializer and fallback-text rules.

Card buttons belong in `actions`, and Carousel cards belong in `elements`.
The shared renderer checks both shapes before direct or managed delivery and
reports invalid fields with a JSON pointer.

```tsx
const approve = Slack.Element.Button({
  text: <Slack.Object.PlainText text="Approve" />,
});
const card = Slack.Block.Card({
  title: <Slack.Object.MarkdownText text="*Deploy ready*" />,
  actions: [approve],
});

await thread.post(<Slack.Block.Carousel elements={[card]} />);
```

The generated [native catalog](../channels/native-catalogs.md) lists the 20
message blocks and all exported elements and objects. Run
`pnpm audit:channel-native-catalogs` to compare it with Slack's live docs.

#### Data visualization blocks

`Slack.Block.DataVisualization` implements Slack's full pie, bar, area, and
line chart contract. The SDK checks the provider limits and cross-field rules
before sending the message, including matching every series point to the
ordered axis categories and allowing at most two charts per message.

```tsx
import { createChannel, defineChannelComponent } from "@copilotkit/channels";
import { Slack } from "@copilotkit/channels-slack";
import { z } from "zod";

const WeatherCard = defineChannelComponent({
  name: "show_weather",
  description: "Show a three-day weather forecast.",
  parameters: z.object({
    city: z.string(),
    monday: z.number(),
    tuesday: z.number(),
    wednesday: z.number(),
  }),
  render: ({ city, monday, tuesday, wednesday }) => (
    <Slack.Block.DataVisualization
      title={`${city} forecast`}
      chart={{
        type: "line",
        series: [
          {
            name: "Temperature",
            data: [
              { label: "Mon", value: monday },
              { label: "Tue", value: tuesday },
              { label: "Wed", value: wednesday },
            ],
          },
        ],
        axis_config: {
          categories: ["Mon", "Tue", "Wed"],
          y_label: "Temperature (F)",
        },
      }}
    />
  ),
});

const bot = createChannel({
  // ...existing options
  components: [WeatherCard],
});
```

See Slack's [data visualization block reference](https://docs.slack.dev/reference/block-kit/blocks/data-visualization-block/)
for the provider field definitions and limits.

### Per-element budget

Slack caps every element. The renderer degrades by truncate-with-overflow /
clamp — it never silently drops content. Limits live in `SLACK_LIMITS`:

| Limit              | Value | Element                    |
| ------------------ | ----- | -------------------------- |
| `blocksPerMessage` | 50    | blocks per message         |
| `sectionText`      | 3000  | section body chars         |
| `headerText`       | 150   | header chars               |
| `fieldsPerSection` | 10    | fields per section         |
| `fieldText`        | 2000  | field chars                |
| `actionsElements`  | 25    | controls per actions row   |
| `contextElements`  | 10    | elements per context block |
| `buttonText`       | 75    | button label chars         |
| `actionId`         | 255   | `action_id` chars          |
| `buttonValue`      | 2000  | button value chars         |
| `selectOptions`    | 100   | options per select         |

### Colored cards

`<Message accent="#RRGGBB">` renders as a Slack attachment with a colored
left bar (Block Kit blocks have no native accent, so accented messages are
posted as `attachments: [{ color, blocks }]`).

### Streaming

By default, replies stream via Slack's **native streaming API**
(`chat.startStream` / `appendStream` / `stopStream`) wherever the reply target
is a thread — a true streaming UI rendering **raw markdown** (so real tables and
fenced code render natively). A whole turn streams into **one** message: text
from every step accumulates into a single bubble (Slack documents only a 12k
char limit _per append_, with no cumulative cap, so there is no multi-message
splitting). Tool-call progress is hidden by default so the final reply stays
clean. Pass `showToolStatus: true` to surface calls as native in-message
**`task_update`** chunks (a "timeline" of `Using …` → `Used …` steps) instead
of separate status messages. Workspaces where structured chunks aren't
available degrade automatically to `:wrench:` status rows.

```ts
slack({
  botToken,
  appToken,
  showToolStatus: true,
});
```

Flat DMs (no thread) and any workspace where the streaming API is unavailable
fall back automatically to the shipped `chat.update` transport (throttled edits,
multi-message chunking, mid-stream bracket auto-close, Markdown → mrkdwn
translation). Pass `streaming: "legacy"` to force the `chat.update` transport
everywhere. The fallback is transparent — **opting in can never break a bot**:
the first `startStream` failure marks the workspace legacy and redoes the stream
the old way.

### Feedback buttons (opt-in)

Pass `feedback` to attach Slack's native AI feedback row (👍/👎,
`context_actions` + `feedback_buttons`) to each finalized streamed reply. Clicks
are routed straight to your handler — they never reach the engine's interaction
dispatch. Without `feedback`, no buttons are shown.

```ts
slack({
  botToken,
  appToken,
  feedback: {
    onFeedback: ({ sentiment, user, channel, messageTs }) => {
      recordFeedback({ sentiment, user, channel, messageTs }); // your telemetry
    },
    // positiveLabel / negativeLabel are optional
  },
});
```

The row is attached at `chat.stopStream` (the only streaming call that accepts
`blocks`), so it appears on the native path only — the legacy `chat.update`
fallback omits it.

### Native "is thinking…" status (everywhere)

While the agent runs, the bot shows Slack's **native** loading status
(`assistant.threads.setStatus`: "is thinking…") on every thread-anchored reply —
channel @-mentions, threads it owns, DMs, and the assistant pane. Slack now
accepts this method with the ordinary **`chat:write`** scope (no `assistant:write`
needed just for the loading state), so it works for channel-based apps too. The
status auto-clears when the reply streams in. Tool progress is surfaced per
surface only when `showToolStatus: true`: the pane uses live composer status
("is using \`tool\`…"); elsewhere it uses the native `task_update` timeline
(or `:wrench:` rows on older workspaces). Set `assistant: false` to opt out of
the status (and pane) entirely.

### Assistant pane (agent-native, default-on)

When the Slack app has the **Agents & AI Apps** toggle (an `assistant_view`
manifest block + the `assistant:write` scope and `assistant_thread_*` events),
the adapter activates Slack's assistant pane with **zero config**:

- Opening the pane posts a greeting + tappable prompt chips, and each pane
  conversation is its own thread (replies stay in-thread).
- While the agent runs, native composer status is shown (see above). Opt in
  with `showToolStatus: true` to show "is using \`tool\`…" per tool call.
- The pane thread is auto-titled from the first message.

Customize via the `assistant` option, or set `assistant: false` to disable pane
handling entirely. Apps **without** the toggle behave exactly as before — the
pane machinery lies dormant.

```ts
slack({
  botToken,
  appToken,
  assistant: {
    greeting: "Hi! I can triage issues, search docs, and more.",
    suggestedPrompts: [
      { title: "Triage my open issues", message: "Triage my open issues" },
    ],
  },
});

// Dynamic behavior when a user opens the pane (layers on top of the defaults):
bot.onThreadStarted(async ({ thread, user }) => {
  await thread.setSuggestedPrompts(promptsFor(user));
  // await thread.setTitle(...) is also available
});
```

### Interactions (ack-first)

Every Slack `block_actions` click is acked immediately (within the **≤3s**
deadline, `ackDeadlineMs = 3000`), then `decodeInteraction` extracts the
opaque minted id (`ck:…`), any tiny `bind()` value, and the message ref, and
hands an `InteractionEvent` to the engine. The token carries only the opaque
id — no props or secrets. Unrelated clicks decode to events the bot
harmlessly ignores.

### Human-in-the-loop

Use `thread.awaitChoice(<Picker .../>)` to post an interactive message and
block until a click resolves it; the resolved value is the clicked control's
value. Agent interrupts (`on_interrupt`) are captured by the run renderer and
dispatched to your `onInterrupt` handler, which posts a picker; the click
resumes the agent via `thread.resume(value)`.

### Sender-profile resolution & file download

Handlers receive `actor`, the Slack account that caused the event, and `user`,
the nullable application user returned by the Channel's `identifyUser` policy.
The standard `"platform"` policy namespaces confirmed humans by provider and
workspace. It does not map bots, apps, system actors, or unknown actors. Inbound
files can be delivered to the agent as multimodal content parts; a tool can post
a file back out via `thread.postFile(...)`.

### Intelligence Memory

Memory is off unless the specific run grants it:

```ts
bot.onMention(async ({ thread }) => {
  await thread.runAgent({
    memory: { user: "read", project: "read-write" },
  });
});
```

User Memory fails before the agent starts when `identifyUser` returns `null`.
Project-only Memory works without an application user. A resumed run with user
Memory must choose `subject: "initiator"` or `subject: "actor"`; callers cannot
pass a raw user ID.

### Built-ins

- `defaultSlackTools` — ships `lookup_slack_user` so the agent can resolve a
  name/handle/email to a `<@USERID>` mention. Spread into `tools`.
- `defaultSlackContext` — tagging procedure, Markdown-vs-mrkdwn guidance, and
  the Slack thread/DM conversation model. Spread into `context`.

## Tool context

There is no Slack-specific tool context. Tools receive the single shared
`ChannelToolContext` from `@copilotkit/channels` (`{ thread, message?, user?, signal?,
platform }`) and reach Slack power only through capability-gated `thread`
methods, which this adapter backs:

- `thread.getMessages()` — the current thread's messages (via
  `conversations.replies`), each a `ThreadMessage` (`{ user?, text, ts?,
isBot? }`).
- `thread.lookupUser(query)` — resolve a name/handle/email to a `ProviderActor`.
- `thread.postFile({ bytes, filename, title?, altText? })` — upload a file
  back into the thread (`files.uploadV2`).

This keeps tools portable: define them with `defineChannelTool({...})` and they
work against any adapter that advertises the same capabilities.

## Running the demo

This package is the **library**. A runnable end-to-end demo wiring all of the
above against a real workspace lives in
[`examples/slack`](../../examples/slack).

## Slash commands

The adapter forwards every slash command Slack delivers to the engine, which
routes it to the matching `bot.onCommand` handler (and ignores unregistered
ones). Register handlers on the engine — see
[`@copilotkit/channels`](../channels/README.md):

```ts
bot.onCommand({
  name: "triage",
  description: "Summarize the thread and propose issues.",
  async handler({ thread, text, user }) {
    await thread.runAgent({ prompt: `Triage: ${text}` });
  },
});
```

**You must also declare each command in the Slack app config** ("Slash
Commands" / app manifest) with the same name — Slack won't deliver an
unregistered command, even over Socket Mode. Args arrive as free text
(`ctx.text`); the optional `options` schema is for surfaces with native
structured args (e.g. Discord) and is unused on Slack. The adapter does not
implement `registerCommands`, so the engine skips it (Slack matches commands
dynamically rather than registering them up front).

## OAuth bot scopes

The following bot token scopes are required or relevant depending on the
features your app uses:

| Scope              | Required for                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `chat:write`       | Posting messages, streaming, ephemeral messages (`chat.postEphemeral`), and opening modals (`views.open`) — all share this single scope. |
| `reactions:read`   | Reading reactions; subscribe to `reaction_added` / `reaction_removed` events in the app manifest to receive them.                        |
| `reactions:write`  | Adding or removing reactions via `reactions.add` / `reactions.remove`.                                                                   |
| `assistant:write`  | Native streaming `task_update` tool-timeline chunks and the assistant pane. (The "is thinking…" status works with `chat:write` alone.)   |
| `files:write`      | Uploading files via `thread.postFile()`.                                                                                                 |
| `users:read`       | Resolving Slack user profiles (name, email) via `users.info`.                                                                            |
| `users:read.email` | Resolving user email addresses.                                                                                                          |
| `channels:history` | Reading channel thread messages via `conversations.replies`.                                                                             |
| `groups:history`   | Reading private-channel thread messages via `conversations.replies`.                                                                     |
| `im:history`       | Reading DM thread messages via `conversations.replies`.                                                                                  |
| `mpim:history`     | Reading group-DM thread messages via `conversations.replies`.                                                                            |

### Notes

- **Modals** (`views.open`, `view_submission`, `view_closed`): handled via
  `chat:write` — no additional scope is needed.
- **Ephemeral messages** (`chat.postEphemeral`): covered by `chat:write`.
- **Reactions** (`reactions:read` / `reactions:write`): these scopes alone
  are not enough — you must also subscribe to the `reaction_added` and
  `reaction_removed` events in the Slack app manifest so that Slack delivers
  the events to your bot.

## Hosting the adapter in your app

By default the adapter uses Socket Mode. To receive events over HTTP on your
own server, set `ingress: "handler"`. The adapter then starts no listener. It
exposes `adapter.handler`, a fetch-style function that takes a `Request` and
returns a `Response`. It needs `signingSecret`. It does not need `appToken`.

Mount it on one route. Slack sends events, interactivity and slash commands to
the same endpoint, so set the same URL for the Events API Request URL, the
Interactivity Request URL and each slash command.

```ts
import { Hono } from "hono";
import { HttpAgent } from "@ag-ui/client";
import { createChannel } from "@copilotkit/channels";
import { slack } from "@copilotkit/channels-slack";
import { CopilotRuntime, CopilotKitIntelligence } from "@copilotkit/runtime/v2";
import { createCopilotHonoHandler } from "@copilotkit/runtime/v2/hono";

// Your AG-UI agent. `thread.runAgent()` runs this one.
const agent = new HttpAgent({ url: process.env.AGENT_URL! });

const slackAdapter = slack({
  ingress: "handler",
  signingSecret: process.env.SLACK_SIGNING_SECRET!,
  // Look up the installation of the workspace the event came from.
  authorize: async ({ teamId, enterpriseId, isEnterpriseInstall }) => {
    const row = await db.findInstallation({
      teamId,
      enterpriseId,
      isEnterpriseInstall,
    });
    if (!row) return null; // not installed: Slack gets a 200, the event is dropped
    return {
      botToken: row.botToken,
      botUserId: row.botUserId,
      botId: row.botId,
    };
  },
});

const bot = createChannel({
  name: "support-bot",
  identifyUser: "platform",
  adapters: [slackAdapter],
  managed: false, // keep this Channel direct-only
  agent, // without it, `runAgent()` throws and mentions get no reply
});

bot.onMention(async ({ thread }) => {
  await thread.runAgent();
});

const runtime = new CopilotRuntime({
  // Optional: the agents your CopilotKit frontends call. The Channel does not
  // use them; it runs the `agent` passed to `createChannel`.
  agents: { default: agent },
  intelligence: new CopilotKitIntelligence({
    apiKey: process.env.CPK_INTELLIGENCE_API_KEY!,
  }),
  channels: [bot],
});

const copilot = createCopilotHonoHandler({
  runtime,
  basePath: "/api/copilotkit",
});

const app = new Hono();
app.post("/slack/events", (c) => slackAdapter.handler!(c.req.raw));
app.route("/", copilot);

// The Hono handler starts the Channel's direct adapters on the first `ready()`.
await copilot.channels?.ready();
```

`handler` exists only when `ingress` is `"handler"`, so it is optional in the
type. It verifies the Slack signature on every request. It answers `401` for a
bad signature and `405` for any method other than `POST`.

Before the adapter starts, the handler answers `503` and Slack delivers the
event again. It also answers `503` after the adapter stops.

The handler answers Slack as soon as the event is acknowledged, and the work
goes on after the response. On a serverless or edge host that stops a request
once it has answered, pass `waitUntil` (for example Vercel's `waitUntil` or a
Workers `ctx.waitUntil`) so the adapter can hand it that work to keep alive.

Use `createChannel({ managed: false })` when the Channel runs in a
`CopilotRuntime` with Intelligence. It tells the runtime to start this Channel's
direct adapters and never to attach a managed adapter. The runtime still owns
the Channel's lifecycle, so you do not call `bot.start()`.

### Tokens

| Option          | When you need it                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `botToken`      | One workspace. Pass `botToken` or `authorize`, not both.                                           |
| `signingSecret` | `ingress: "handler"` and `ingress: "server"`.                                                      |
| `appToken`      | Socket Mode. In other modes it is optional. Set it to call `authorizations()` on a platform event. |

### Many workspaces with `authorize`

Pass `authorize` instead of `botToken` to serve many workspaces from one app.
The adapter calls it with
`{ teamId, enterpriseId, userId, isEnterpriseInstall }`. It returns a
`SlackInstallation`: `botToken`, `botUserId`, and optionally `botId` and
`userToken`.

- Incoming events: Bolt calls `authorize` once for every event. There is no
  cache. Bolt skips it for `app_uninstalled` and `tokens_revoked`.
- Sends: the adapter looks up the installation and caches it for 5 minutes per
  workspace. If you remove a workspace, it can keep receiving sends for up to 5
  minutes. The adapter drops the cached entry sooner when an `app_uninstalled`
  event arrives, when a `tokens_revoked` event revokes the bot token, or when
  a send fails with a revoked-token error. A `tokens_revoked` event for user
  tokens only drops nothing. A lookup that throws is not cached. You do not need to evict the
  cache yourself, and there is no option to change the 5 minutes.

What `authorize` returns or throws:

- It returns `null`: the app is not installed in that workspace. An incoming
  event is acknowledged with `200` and dropped. A send fails.
- It throws while the adapter handles an incoming event. The result depends on
  `ingress`:
  - `"handler"`: the adapter answers `500`, so Slack delivers the event again.
  - `"server"`: Bolt's HTTP receiver answers `401`. The adapter does not
    answer `500` here.
  - Socket Mode: Bolt acknowledges the event and drops it. Slack does not
    deliver it again.
- Once the adapter has acknowledged an event, a later failure is never
  delivered again.

On Enterprise Grid, `enterpriseId` and `isEnterpriseInstall` come from the
event. The adapter passes both to `authorize`. Addresses carry them too, so a
send reaches the right installation.

A click or modal from another workspace of the same Grid org needs one more
thing. The payload names the clicker's enterprise, not the enterprise of the
workspace that posted the message. The adapter learns that enterprise from
the turn that posted it, and keeps it in the Channel's `StateStore`. Messages
that the adapter posts to an address with the enterprise (a turn's own
address) also carry it in each button's action id, so their clicks do not
need the store. Modals, older messages and messages posted to an address
without the enterprise do.

- With a shared, durable `StateStore` (pass it as
  `createChannel({ store: { adapter } })`), every replica resolves these
  clicks and modals, also after a restart.
- With the default in-memory store, or an adapter started without a Channel,
  only the process that handled the turn knows the enterprise. After a
  restart, or on another replica, such a click or modal is sent to
  `authorize` with the team alone. If your `authorize` needs the enterprise to
  find a Grid installation, it returns `null` and the event is acknowledged
  and dropped. The same happens after 30 days without a new turn in that
  workspace, when the stored entry expires. Clicks by users of the posting
  workspace itself are not affected.

In authorize mode, conversation keys include the workspace
(`<teamId>:<channelId>::<scope>`). The same channel id in two workspaces never
shares state.

Only events delivered through the bot's own authorization become turns. An
event that Slack delivers only because a person's user token can see it never
becomes a turn. It reaches `onPlatformEvent` only. A DM becomes a turn only
when it belongs to this bot.

### Platform events

`channel.onPlatformEvent("slack", handler)` receives every verified Events API
event next to normal routing. It never changes what becomes a turn. A handler
that throws is logged and does not affect routing. `evt.workspace` is the
installation that Bolt resolved for the event, the same workspace as the
event's turn. In a Slack Connect channel this can differ from the payload's
`team_id`.

```ts
bot.onPlatformEvent("slack", async (evt) => {
  // evt.workspace: { id?, enterpriseId?, isEnterpriseInstall? }, evt.type, evt.payload
  if (evt.type === "member_joined_channel") {
    // ...
  }
  // Set `appToken` to enable this call. It lists every authorization
  // of the event, including the ones that come from user tokens.
  const auths = await evt.authorizations?.();
});
```

### Posting outside a turn

Store a conversation address, then use it later.

Inside a turn, `thread.address` is the address of the current conversation. It
is plain JSON, so you can store it.

```ts
// Open (or find) the DM with a user. Calls conversations.open.
const address = await bot.openDirect({
  platform: "slack",
  teamId: "T123",
  userId: "U456",
});

// Get a thread for an address, then post or run the agent.
const thread = await bot.thread(address);
await thread.post("Your report is ready.");
```

For an Enterprise Grid org-wide install, also pass `enterpriseId` and
`isEnterpriseInstall: true` to `openDirect`. Both are optional.

On Enterprise Grid, an address or `openDirect` call with only `teamId` uses
the enterprise and org-wide flag the adapter learned for that team from its
turns (kept in the Channel's `StateStore`, see above). If that installation
is not accepted, `authorize` is asked with the other org-wide flag (when that
is accepted, the adapter remembers the new flag), then with the team alone. When nothing was learned, `authorize` gets the team alone.
An `enterpriseId` you pass always wins.

`openDirect` returns the address of the DM, `{ platform: "slack", teamId,
channel }`. The address also has `enterpriseId` and `isEnterpriseInstall` when
you passed them. `openDirect` throws `NotReachableError` when Slack returns no
channel id. `bot.thread(address)` throws `NotReachableError` when no adapter
serves the platform.

In authorize mode, `bot.thread(address)` and `bot.openDirect` throw
`NotInstalledError` when the workspace is no longer installed.

Actions bound by posts on the thread route back to that conversation.

## What's NOT in v1

- Built-in OAuth install flow. You run the install flow and store the
  installations. The adapter asks you for them through `authorize`.

## Exports

`slack`, `SlackAdapter`, `SlackAdapterOptions`, `SlackAssistantOptions`,
`SlackRespondToOptions`, `SlackInstallation`, `SlackAuthorize`,
`SlackAuthorizeSource`, `SlackWorkspaceRef`;
`createRunRenderer`; `decodeInteraction`, `conversationKeyOf`; `renderBlockKit`,
`renderSlackMessage`, `SLACK_LIMITS`; `defaultSlackTools`,
`lookupSlackUserTool`, `defaultSlackContext` (+ the individual context
entries); `markdownToMrkdwn`; and the
preserved mechanics (`SlackConversationStore`, `MessageStream`,
`ChunkedMessageStream`, `NativeMessageStream`, `attachSlackListener`,
`attachAssistant`, `SanitizingHttpAgent` (deprecated — Channels sanitize by
default), `buildFileContentParts`,
`autoCloseOpenMarkdown`, and supporting types).

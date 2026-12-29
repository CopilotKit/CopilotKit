import type { Message, ToolCall, ToolMessage } from "@ag-ui/core";
import { ɵisForwardedToClientPlaceholder } from "@copilotkit/core";

/**
 * How the chat shows tool calls.
 *
 * - `"grouped"` (default): calls made in a row share one card, collapsed to a
 *   summary ("Used 3 tools") that opens to a row per call.
 * - `"line"`: the same grouping as a quiet line of text, like the reasoning
 *   message's "Thought for 4 seconds".
 * - `"stacked"`: the latest call on top of a stack of the earlier ones; click
 *   to fan the stack out into its cards.
 * - `"turn"`: the agent works in the open (narration, then a row per call),
 *   and when the reply is done everything before it folds into "Worked for 9s".
 *   A call drawn by its own renderer stays in place as part of the reply.
 * - `"separate"`: every call gets its own card, as before grouping existed.
 *
 * Only calls drawn by a renderer that opts into grouping (`group: true`) are
 * grouped; CopilotKit's built-in card from `useDefaultRenderTool()` does. Any
 * other call always shows on its own and splits the group around it.
 */
export type CopilotChatToolCallDisplay =
  | "grouped"
  | "line"
  | "stacked"
  | "turn"
  | "separate";

/** One tool call and, once it has finished, the message carrying its result. */
export interface ToolCallEntry {
  toolCall: ToolCall;
  toolMessage?: ToolMessage;
}

export type ToolCallSegment =
  /** Consecutive calls drawn by renderers that opted into grouping. */
  | {
      kind: "group";
      id: string;
      calls: ToolCallEntry[];
      /** Nothing renders after this group yet, so a running agent may add to it. */
      trailing: boolean;
    }
  /**
   * A call drawn by a renderer that didn't opt into grouping, or with no
   * renderer at all. The latter renders nothing (and warns in development)
   * without breaking a group.
   */
  | { kind: "call"; id: string; call: ToolCallEntry; rendered: boolean };

/** What one assistant message's tool-call area renders. */
export interface ToolCallLayout {
  segments: ToolCallSegment[];
  /** Changes whenever anything this layout renders changes; for memoization. */
  signature: string;
}

/** Which tool-call renderers are registered. */
export interface ToolCallRendererNames {
  /** Tool names with a renderer of their own. */
  named: ReadonlySet<string>;
  /** Of those, the ones whose renderer opted into grouping. */
  groupedNames: ReadonlySet<string>;
  /** A wildcard (`"*"`) renderer is registered. */
  wildcard: boolean;
  /** The wildcard renderer opted into grouping (the built-in card does). */
  wildcardGroups: boolean;
}

function contentLength(content: ToolMessage["content"]): number {
  return typeof content === "string"
    ? content.length
    : JSON.stringify(content ?? "").length;
}

const entrySignature = ({ toolCall, toolMessage }: ToolCallEntry) =>
  [
    toolCall.id,
    toolCall.function.name,
    toolCall.function.arguments.length,
    toolMessage
      ? `${contentLength(toolMessage.content)}${toolMessage.error ? "!" : ""}`
      : "-",
  ].join(":");

function signatureOf(segments: ToolCallSegment[]): string {
  return segments
    .map((segment) =>
      segment.kind === "call"
        ? `c(${entrySignature(segment.call)})`
        : `g${segment.trailing ? "*" : ""}(${segment.calls.map(entrySignature).join(",")})`,
    )
    .join("|");
}

/** Index of tool results by the call they answer. */
export function getToolResults(messages: Message[]): Map<string, ToolMessage> {
  const results = new Map<string, ToolMessage>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    const existing = results.get(message.toolCallId);
    // A transport placeholder is not the call's answer. A replayed history can
    // hold the placeholder and the saved result for the same call, and the
    // saved result may come first, so a later placeholder must not hide it.
    if (
      existing &&
      !ɵisForwardedToClientPlaceholder(existing.content) &&
      ɵisForwardedToClientPlaceholder(message.content)
    ) {
      continue;
    }
    results.set(message.toolCallId, message);
  }
  return results;
}

/**
 * Lays out the tool calls of every assistant message in `rendered`.
 *
 * Calls drawn by a renderer that opted into grouping join the group that's
 * open; anything else that shows between them closes it: assistant text, a
 * user, reasoning or activity message, or a call drawn by any other renderer. A group belongs to
 * the message where it starts, so later messages whose calls joined it render
 * no tool calls themselves.
 *
 * @param rendered - The messages as the chat renders them, in order.
 * @param all - Every message, for finding tool results (a transform may hide them).
 * @param renderers - The registered renderers.
 */
export function getToolCallLayouts(
  rendered: Message[],
  all: Message[],
  renderers: ToolCallRendererNames,
): Map<string, ToolCallLayout> {
  const results = getToolResults(all);
  const layouts = new Map<string, ToolCallSegment[]>();
  let open: Extract<ToolCallSegment, { kind: "group" }> | undefined;

  for (const message of rendered) {
    if (message.role === "tool") continue;
    if (message.role !== "assistant") {
      open = undefined;
      continue;
    }
    if (typeof message.content === "string" && message.content.trim()) {
      open = undefined;
    }

    const segments: ToolCallSegment[] = [];
    layouts.set(message.id, segments);
    // Streaming can repeat a call: keep its first position, last content.
    const toolCalls = new Map<string, ToolCall>();
    for (const toolCall of message.toolCalls ?? []) {
      toolCalls.set(toolCall.id, toolCall);
    }
    for (const toolCall of toolCalls.values()) {
      const entry = { toolCall, toolMessage: results.get(toolCall.id) };

      const name = toolCall.function.name;
      const named = renderers.named.has(name);
      const rendered = named || renderers.wildcard;
      const groups = named
        ? renderers.groupedNames.has(name)
        : renderers.wildcardGroups;

      if (!rendered || !groups) {
        if (rendered) open = undefined;
        segments.push({ kind: "call", id: toolCall.id, call: entry, rendered });
      } else if (open) {
        open.calls.push(entry);
      } else {
        open = {
          kind: "group",
          id: toolCall.id,
          calls: [entry],
          trailing: false,
        };
        segments.push(open);
      }
    }
  }
  if (open) open.trailing = true;

  const layout = new Map<string, ToolCallLayout>();
  for (const [id, segments] of layouts) {
    layout.set(id, { segments, signature: signatureOf(segments) });
  }
  return layout;
}

/** A reply's working phase, for the `"turn"` display. */
export interface TurnWork {
  /** Stable across the turn's life: the id of the user message it answers. */
  key: string;
  /** The first assistant-side message, where the "Worked for" line goes. */
  firstMessageId: string;
  /** Everything the reply did before its answer: see {@link getTurnWork}. */
  workMessageIds: ReadonlySet<string>;
  /**
   * The reply's reasoning messages, in order. While the agent works, only the
   * last one shows: thinking is one live line that replaces itself, not a row
   * per thought. The whole trace comes back when the folded work is opened.
   */
  reasoningIds: readonly string[];
  /**
   * The reply's last work message, when it has text and no text comes after
   * it. Its text is the answer, so it stays out.
   */
  replyTextMessageId?: string;
  /**
   * The calls that fold into the work. A call drawn by its own renderer
   * isn't one of them: it stays in place as part of the reply.
   */
  calls: ToolCallEntry[];
  /** No user message follows, so the agent may still be working on it. */
  isLatest: boolean;
}

const hasText = (message: Message) =>
  message.role === "assistant" &&
  typeof message.content === "string" &&
  message.content.trim().length > 0;

/**
 * Finds the working phase of every reply in `rendered`: its messages up to the
 * last one whose calls fold into a group, plus the thinking and the silent
 * messages that trail it. Text in there was narration; the reply's last text
 * is the answer. A call drawn by its own renderer (a question card, a draft)
 * isn't work, so a reply that ends on one keeps the answer written before it.
 * Replies with no grouped calls are omitted, except the latest, which may be
 * about to make some.
 *
 * The trailing part matters: an agent that thinks once more after its last
 * tool call would otherwise leave those "Thought for 2 seconds" lines outside
 * the work, where nothing ever folds them away.
 */
export function getTurnWork(
  rendered: Message[],
  layouts: Map<string, ToolCallLayout>,
): Map<string, TurnWork> {
  const turns = new Map<string, TurnWork>();
  let start = 0;
  while (start < rendered.length) {
    let end = start;
    while (end < rendered.length && rendered[end]!.role !== "user") end++;
    const key = start > 0 ? rendered[start - 1]!.id : "start";
    const visible = rendered
      .slice(start, end)
      .filter((message) => message.role !== "tool");
    const isLatest = end === rendered.length;

    // A message's calls may sit in a group an earlier message owns, so
    // collect every grouped call first, then find the last message making one.
    const calls: ToolCallEntry[] = [];
    for (const message of visible) {
      for (const segment of layouts.get(message.id)?.segments ?? []) {
        if (segment.kind === "group") calls.push(...segment.calls);
      }
    }
    const grouped = new Set(calls.map((entry) => entry.toolCall.id));
    let lastWork = -1;
    visible.forEach((message, index) => {
      if (
        message.role === "assistant" &&
        message.toolCalls?.some((call) => grouped.has(call.id))
      ) {
        lastWork = index;
      }
    });

    // Work runs past the last grouped call, over the thinking and the silent
    // messages that follow it, and stops at the text that answers. Only past
    // a real call, though: a reply that called nothing has no work summary to
    // fold into (it would read "Used 0 tools"), so folding its thinking would
    // put it somewhere the reader can't open.
    let workEnd = lastWork;
    for (
      let index = lastWork + 1;
      lastWork >= 0 && index < visible.length;
      index++
    ) {
      if (hasText(visible[index]!)) break;
      workEnd = index;
    }

    const first = visible[0];
    if (first && (calls.length > 0 || isLatest)) {
      // The last work message's text answers when no text comes after it.
      // Anything after it that writes nothing, like a card, doesn't change
      // that.
      const lastWorkMessage = visible[lastWork];
      const replyTextMessageId =
        lastWorkMessage &&
        hasText(lastWorkMessage) &&
        !visible.slice(lastWork + 1).some(hasText)
          ? lastWorkMessage.id
          : undefined;

      const work = visible.slice(0, workEnd + 1);

      turns.set(key, {
        key,
        firstMessageId: first.id,
        workMessageIds: new Set(work.map((message) => message.id)),
        reasoningIds: work
          .filter((message) => message.role === "reasoning")
          .map((message) => message.id),
        replyTextMessageId,
        calls,
        isLatest,
      });
    }
    start = end + 1;
  }
  return turns;
}

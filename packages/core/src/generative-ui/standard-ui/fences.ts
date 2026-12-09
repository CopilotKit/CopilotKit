// The UI fences of an assistant message in the markdown transport, read with
// the same rules as the Standard UI producer of the runtime
// (`StandardUIProducer`, path 2: text). The runtime makes one surface for
// each UI fence. The renderers find that surface by the id that the producer
// gave it, so the two must count the same fences.
import type { Message } from "@ag-ui/client";

/** A fence opener line, as the producer reads it. */
const OPENER = /^\s*```([\w.+-]+)(.*)$/;
/** One `name="value"`, `name='value'` or `name=value` attribute. */
const ATTRIBUTE = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/g;
/** The short fence name of the A2UI language. */
const A2UI_FENCE_NAME = "a2ui";

/**
 * One part of an assistant message, in source order: prose, or a UI fence
 * with the id of the surface that the runtime made for it.
 */
export type ɵMessageFencePart =
  | { kind: "markdown"; text: string }
  | { kind: "fence"; surfaceId: string };

function attributesOf(text: string) {
  const attributes = new Map<string, string>();
  const matches = text.matchAll(ATTRIBUTE);
  for (const [, name = "", double, single, bare] of matches) {
    attributes.set(name, double ?? single ?? bare ?? "");
  }
  return attributes;
}

/**
 * The attributes of a UI fence opener, or undefined for a line that does
 * not open a UI fence. A UI fence is ```` ```ui language="..." ```` or
 * ```` ```a2ui ````.
 */
function uiOpenerOf(line: string) {
  const match = OPENER.exec(line);
  if (match === null) return undefined;
  const [, name, rest = ""] = match;
  const attributes = attributesOf(rest);
  const isUIFence =
    (name === "ui" && attributes.has("language")) || name === A2UI_FENCE_NAME;
  return isUIFence ? attributes : undefined;
}

/**
 * Splits an assistant message, complete or still streaming, into prose and
 * UI fences. Each fence gets the id of the surface that the runtime made
 * for it:
 *
 * - its `surface="<id>"` attribute, when it has one;
 * - else `messageId` for the first UI fence of the message, and
 *   `<messageId>-<n>` for the next ones (n = 1, 2, ...). A fence with a
 *   `surface` attribute is counted too.
 *
 * The rules are those of the producer: an opener line can start with
 * spaces, every line outside a UI fence is read (also the lines of other
 * code blocks), and a UI fence ends at a line that is only "```" after
 * leading spaces. A last line that is still streaming in and reads as an
 * opener starts a fence too, so its marker never shows as prose.
 *
 * Two fences with the same surface id show one surface: only the first one
 * gives a `fence` part.
 *
 * @param content - The text of the assistant message.
 * @param messageId - The id of the assistant message.
 *
 * @example
 * ```ts
 * ɵsplitMessageFences("Hi\n```a2ui\n...\n```\n", "m1");
 * // [{ kind: "markdown", text: "Hi\n" }, { kind: "fence", surfaceId: "m1" }]
 * ```
 */
export function ɵsplitMessageFences(content: string, messageId: string) {
  const parts: ɵMessageFencePart[] = [];
  const shown = new Set<string>();
  let proseStart = 0;
  let fenceCount = 0;
  let isInFence = false;
  const pushProse = (end: number) => {
    if (end > proseStart) {
      parts.push({ kind: "markdown", text: content.slice(proseStart, end) });
    }
  };
  let lineStart = 0;
  while (lineStart <= content.length) {
    const newline = content.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? content.length : newline;
    const nextLineStart = lineEnd + 1;
    const line = content.slice(lineStart, lineEnd);
    if (isInFence) {
      if (line.trimStart() === "```") {
        isInFence = false;
        proseStart = Math.min(nextLineStart, content.length);
      }
    } else {
      const attributes = uiOpenerOf(line);
      if (attributes !== undefined) {
        pushProse(lineStart);
        const surfaceId =
          attributes.get("surface") ??
          (fenceCount === 0 ? messageId : `${messageId}-${fenceCount}`);
        if (!shown.has(surfaceId)) {
          shown.add(surfaceId);
          parts.push({ kind: "fence", surfaceId });
        }
        fenceCount += 1;
        isInFence = true;
      }
    }
    if (newline < 0) break;
    lineStart = nextLineStart;
  }
  if (!isInFence) pushProse(content.length);
  return parts;
}

/**
 * True when `surfaceId` is the surface of a UI fence of an assistant message
 * of `messages`, by the rules of {@link ɵsplitMessageFences}: a fence with
 * `surface="<id>"`, or the message id, or the message id plus `-<n>`. The
 * markdown renderer draws those surfaces in their message, so the chat must
 * not draw them a second time.
 *
 * @param surfaceId - The id of the surface.
 * @param messages - The messages of the thread.
 *
 * @example
 * ```ts
 * ɵisMessageFenceSurfaceId("m1-1", agent.messages); // true when m1 has two UI fences
 * ```
 */
export function ɵisMessageFenceSurfaceId(
  surfaceId: string,
  messages: readonly Message[],
) {
  return messages.some((message) => {
    if (message.role !== "assistant") return false;
    if (typeof message.content !== "string") return false;
    const parts = ɵsplitMessageFences(message.content, message.id);
    return parts.some(
      (part) => part.kind === "fence" && part.surfaceId === surfaceId,
    );
  });
}

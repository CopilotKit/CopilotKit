/**
 * A2UI in an agent's text reply: the agent writes prose, and A2UI messages in
 * ```a2ui code fences, one JSON message per line.
 */

/** The language tag of an A2UI code fence. */
export const A2UI_FENCE_LANGUAGE = "a2ui";

const FENCE_OPEN = /^\s*```a2ui\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;

/** A fence line that is not valid JSON. */
export interface A2uiTextLineError {
  /** The line, trimmed. */
  line: string;
  /** Why it could not be parsed. */
  message: string;
}

/** A reply split into its prose and the A2UI lines of its fences. */
export interface A2uiTextParts {
  /** The text outside the fences, trimmed. */
  prose: string;
  /** Every complete fence line, trimmed, in order. */
  lines: string[];
}

/**
 * Splits a reply into prose and the A2UI lines of its ```a2ui fences. A fence
 * line counts only once it is complete: a newline follows it, or its fence
 * closed. So a line that is still streaming is left for a later call.
 *
 * @param text - The reply so far.
 */
export function splitA2uiText(text: string): A2uiTextParts {
  const rows = text.split("\n");
  const prose: string[] = [];
  const lines: string[] = [];
  let inFence = false;
  rows.forEach((row, index) => {
    if (!inFence && FENCE_OPEN.test(row)) {
      inFence = true;
    } else if (inFence && FENCE_CLOSE.test(row)) {
      inFence = false;
    } else if (!inFence) {
      prose.push(row);
    } else if (index < rows.length - 1 && row.trim()) {
      lines.push(row.trim());
    }
  });
  return { prose: prose.join("\n").trim(), lines };
}

/**
 * The prose of a reply, without its ```a2ui fences.
 *
 * @param text - The reply.
 */
export function stripA2uiFences(text: string) {
  return splitA2uiText(text).prose;
}

/** What one {@link A2uiTextReader.read} call found. */
export interface A2uiTextReadResult {
  /** The messages of the new complete lines, parsed from JSON. */
  messages: unknown[];
  /** The new complete lines that are not valid JSON. */
  errors: A2uiTextLineError[];
}

/** Reads the A2UI messages of streaming replies, each line once. */
export interface A2uiTextReader {
  /**
   * Returns the messages of the lines that completed since the last call
   * for the same reply. Call it with the whole reply each time it grows.
   *
   * @param replyId - A stable id of the reply, such as its message id.
   * @param text - The whole reply so far.
   */
  read(replyId: string, text: string): A2uiTextReadResult;
  /** Forgets every reply, so the next reads start from the first line. */
  reset(): void;
}

/**
 * Creates an {@link A2uiTextReader}. It remembers how many fence lines of
 * each reply it already returned. A reply whose text no longer starts with
 * the text it read before (an edit, not a stream) is read again from the
 * start.
 *
 * @example
 * ```ts
 * const reader = createA2uiTextReader();
 * const { messages } = reader.read(message.id, message.content);
 * processor.processMessages(messages);
 * ```
 */
export function createA2uiTextReader(): A2uiTextReader {
  const seen = new Map<string, { text: string; count: number }>();
  return {
    read(replyId, text) {
      const before = seen.get(replyId);
      const start = before && text.startsWith(before.text) ? before.count : 0;
      const { lines } = splitA2uiText(text);
      seen.set(replyId, { text, count: lines.length });
      const result: A2uiTextReadResult = { messages: [], errors: [] };
      for (const line of lines.slice(start)) {
        try {
          result.messages.push(JSON.parse(line));
        } catch (error) {
          const message = error instanceof Error ? error.message : "Bad JSON";
          result.errors.push({ line, message });
        }
      }
      return result;
    },
    reset() {
      seen.clear();
    },
  };
}

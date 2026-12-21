/** One A2UI message line from an ```a2ui fence, with a key that is stable while the reply streams. */
export interface FenceLine {
  key: string;
  json: string;
}

/** A reply split into prose and the complete A2UI lines of its fences. */
export interface SplitReply {
  prose: string;
  lines: FenceLine[];
}

const FENCE_OPEN = /^\s*```a2ui\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;

/**
 * Splits an assistant reply into its prose and the A2UI messages in its
 * ```a2ui fences. A fence line counts only once it is complete (a newline
 * follows it, or the fence closed), so a line still streaming is left for
 * the next call.
 */
export function splitReply(messageId: string, text: string): SplitReply {
  const rows = text.split("\n");
  const prose: string[] = [];
  const lines: FenceLine[] = [];
  let inFence = false;
  let fence = 0;
  rows.forEach((row, index) => {
    const complete = index < rows.length - 1;
    if (!inFence && FENCE_OPEN.test(row)) {
      inFence = true;
      fence += 1;
      return;
    }
    if (inFence && FENCE_CLOSE.test(row)) {
      inFence = false;
      return;
    }
    if (!inFence) {
      prose.push(row);
      return;
    }
    if (complete && row.trim()) {
      lines.push({ key: `${messageId}:${fence}:${index}`, json: row.trim() });
    }
  });
  return { prose: prose.join("\n").trim(), lines };
}

/**
 * Streaming-polish layer for Teams' post-then-edit streaming.
 *
 * While an agent is mid-stream the buffer is usually an *unfinished* markdown
 * document: an open code fence, an unclosed `**`, etc. Teams renders message
 * text as markdown, so editing the message with unbalanced text makes the rest
 * of the bubble render broken (a stray ``` turns the remainder into a code
 * block until the closer arrives, a dangling `**` bolds the rest, and so on).
 *
 * `autoCloseOpenMarkdown` returns a balanced copy of the buffer by appending the
 * minimum set of closers needed for well-formed display. When the agent later
 * emits the real closer the buffer balances on its own and this adds nothing,
 * so the *committed* (finalized) message has no synthetic closers.
 *
 * Handled, in priority order:
 *   1. Unclosed fenced code blocks ``` (most severe: leaks code styling)
 *   2. Unclosed inline code
 *   3. Unclosed bold `**` / `__`, italic `*` / `_`, strike `~~`
 *
 * Heuristics:
 *   - A marker with no content after it (trailing `**`) is NOT closed. The
 *     agent may just be opening it; closing would flash a transient `****`.
 *   - Markers inside code/fence regions don't count.
 *   - Closers are emitted innermost-first so the structure nests correctly.
 */

// Private-use codepoints that will never appear in agent markdown, used to
// stash already-balanced regions while we scan for the dangling opener.
const SENTINEL_FENCE = "\uE000";
const SENTINEL_INLINE = "\uE001";

export function autoCloseOpenMarkdown(text: string): string {
  if (!text) return text;

  // ── 1. Fenced code blocks ──────────────────────────────────────────
  const fences: string[] = [];
  let work = text.replace(/```[\s\S]*?```/g, (m) => {
    fences.push(m);
    return `${SENTINEL_FENCE}${fences.length - 1}${SENTINEL_FENCE}`;
  });

  const openFenceIdx = work.indexOf("```");
  let openFenceTail = "";
  if (openFenceIdx >= 0) {
    openFenceTail = work.slice(openFenceIdx);
    work = work.slice(0, openFenceIdx);
  }

  // ── 2. Inline code regions ─────────────────────────────────────────
  const inlines: string[] = [];
  work = work.replace(/`[^`\n]+`/g, (m) => {
    inlines.push(m);
    return `${SENTINEL_INLINE}${inlines.length - 1}${SENTINEL_INLINE}`;
  });

  const openBacktickIdx = work.indexOf("`");
  let openBacktickTail = "";
  if (openBacktickIdx >= 0) {
    openBacktickTail = work.slice(openBacktickIdx);
    work = work.slice(0, openBacktickIdx);
  }

  // ── 3. Bold / italic / strike via stack scan ──────────────────────
  const stack = scanBracketStack(work);
  const closers = stack.slice().toReversed().join("");

  // ── 4. Reassemble ─────────────────────────────────────────────────
  // Insert closers BEFORE trailing whitespace so "**bold " → "**bold**".
  let output = work;
  if (closers) {
    const trail = output.match(/\s*$/)?.[0] ?? "";
    output = output.slice(0, output.length - trail.length) + closers + trail;
  }

  if (openBacktickTail) {
    output += openBacktickTail;
    if (hasContentAfterMarker(openBacktickTail, "`")) output += "`";
  }

  output = output.replace(
    new RegExp(`${SENTINEL_INLINE}(\\d+)${SENTINEL_INLINE}`, "g"),
    (_, idx) => inlines[Number(idx)] ?? "",
  );

  if (openFenceTail) {
    output += openFenceTail;
    if (hasFenceCodeContent(openFenceTail)) {
      output += openFenceTail.endsWith("\n") ? "```" : "\n```";
    }
  }

  output = output.replace(
    new RegExp(`${SENTINEL_FENCE}(\\d+)${SENTINEL_FENCE}`, "g"),
    (_, idx) => fences[Number(idx)] ?? "",
  );

  return output;
}

/**
 * Walk `text` and return the unbalanced bracket stack. Recognises (longest
 * first) `**`, `__`, `~~`, then `*`, `_`, so `**` is one bold marker, not two
 * italics. A trailing marker with no content after it is dropped (closing it
 * would flash a transient `****`).
 */
function scanBracketStack(text: string): string[] {
  const stack: string[] = [];
  const tryToggle = (m: string, canOpen = true) => {
    if (stack[stack.length - 1] === m) stack.pop();
    else if (canOpen) stack.push(m);
  };

  let i = 0;
  while (i < text.length) {
    if (closesSingleFirst(text, i, stack[stack.length - 1])) {
      stack.pop();
      i += 1;
    } else if (text.startsWith("**", i)) {
      tryToggle("**");
      i += 2;
    } else if (text.startsWith("__", i)) {
      tryToggle("__");
      i += 2;
    } else if (text.startsWith("~~", i)) {
      tryToggle("~~");
      i += 2;
    } else if (text[i] === "*" || text[i] === "_") {
      if (!isLiteralMarker(text, i)) {
        tryToggle(text[i]!, canOpenEmphasis(text, i));
      }
      i += 1;
    } else {
      i += 1;
    }
  }

  while (stack.length > 0) {
    const last = stack[stack.length - 1]!;
    const lastIdx = text.lastIndexOf(last);
    if (lastIdx < 0) break;
    const after = text.slice(lastIdx + last.length);
    if (/^\s*$/.test(after)) stack.pop();
    else break;
  }

  return stack;
}

/**
 * True when a run of three or more at `i` closes the open single marker `top`
 * before the double one around it, as in `***both***` or `__bold _both___`.
 */
function closesSingleFirst(
  text: string,
  i: number,
  top: string | undefined,
): boolean {
  if (top !== "*" && top !== "_") return false;
  return text.startsWith(top.repeat(3), i) && /\S/.test(text[i - 1] ?? " ");
}

/**
 * True when the lone `*` or `_` at `i` is plain text rather than emphasis:
 * escaped, surrounded by whitespace (`2 * 3`, a `* ` bullet), or an underscore
 * inside a word (`user_id`).
 */
function isLiteralMarker(text: string, i: number): boolean {
  const prev = text[i - 1] ?? " ";
  const next = text[i + 1];
  // An even run of backslashes is escaped backslashes, not an escaped marker.
  let backslashes = 0;
  while (text[i - 1 - backslashes] === "\\") backslashes += 1;
  if (backslashes % 2 === 1) return true;
  if (next === undefined) return false;
  if (/\s/.test(prev) && /\s/.test(next)) return true;
  return text[i] === "_" && wordCharBefore(text, i) && wordCharAfter(text, i);
}

/**
 * True when the lone marker at `i` can open emphasis. One at the end of a word
 * (`5* per seat`, `see note*.`) cannot, nor can the first underscore of a name
 * like `_user_id`, nor one directly between two code spans. A `*` that ends the
 * text can: a long reply may be split right after its opener.
 */
function canOpenEmphasis(text: string, i: number): boolean {
  if (/^_[\p{L}\p{N}]+_[\p{L}\p{N}]/u.test(text.slice(i))) return false;
  if (text[i - 1] === SENTINEL_INLINE && text[i + 1] === SENTINEL_INLINE) {
    return false;
  }
  const atEnd = i === text.length - 1;
  if (wordCharBefore(text, i)) {
    return text[i] === "*" && (atEnd || wordCharAfter(text, i));
  }
  return atEnd || !/\s/.test(text[i + 1]!);
}

// Two code units on each side, so a letter stored as a surrogate pair counts.
function wordCharBefore(text: string, i: number): boolean {
  return /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, i - 2), i));
}

function wordCharAfter(text: string, i: number): boolean {
  return /^[\p{L}\p{N}]/u.test(text.slice(i + 1, i + 3));
}

function hasContentAfterMarker(tail: string, marker: string): boolean {
  if (!tail.startsWith(marker)) return false;
  return /\S/.test(tail.slice(marker.length));
}

/**
 * True if a ```` ```<lang>?\n<content> ```` buffer has actual code past the
 * optional language line (the first newline separates the language tag from the
 * code body). A buffer still on the language line has nothing to close yet.
 */
function hasFenceCodeContent(tail: string): boolean {
  if (!tail.startsWith("```")) return false;
  const after = tail.slice(3);
  const nl = after.indexOf("\n");
  if (nl < 0) return false;
  return /\S/.test(after.slice(nl + 1));
}

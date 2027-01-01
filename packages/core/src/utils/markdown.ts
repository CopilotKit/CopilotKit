const isWhitespace = (c: string | undefined): boolean =>
  c !== undefined && /\s/.test(c);

const isWordChar = (c: string | undefined): boolean =>
  c !== undefined && /[\p{L}\p{N}]/u.test(c);

const canOpenEmphasis = (
  prevChar: string | undefined,
  nextChar: string | undefined,
): boolean =>
  nextChar === undefined
    ? prevChar === undefined || isWhitespace(prevChar)
    : !isWhitespace(nextChar);

interface OpenFence {
  indent: string;
  marker: string;
}

/** CommonMark: a backtick fence's info string may not contain a backtick. */
const canBeFence = (marker: string, rest: string): boolean =>
  marker[0] !== "`" || !rest.includes("`");

/**
 * The fence a fenced code block is still inside at the end of `text`, if any.
 * A closing fence uses the same character, is at least as long as its opener
 * and has only spaces/tabs after it; an opening fence may carry an info string.
 */
function unclosedFence(text: string): OpenFence | null {
  let open: OpenFence | null = null;
  for (const match of text.matchAll(/^([ \t]*)(`{3,}|~{3,})([^\r\n]*)/gm)) {
    // Multiline `^` also matches after U+2028/U+2029, which CommonMark
    // treats as ordinary characters; a fence line follows \r, \n or the start.
    if (match.index > 0) {
      const prev = text[match.index - 1]!;
      if (prev !== "\n" && prev !== "\r") continue;
    }
    const indent = match[1]!;
    const marker = match[2]!;
    if (!canBeFence(marker, match[3]!)) continue;
    if (!open) {
      open = { indent, marker };
    } else if (
      /^[ \t]*$/.test(match[3]!) &&
      marker[0] === open.marker[0] &&
      marker.length >= open.marker.length
    ) {
      open = null;
    }
  }
  return open;
}

export function completePartialMarkdown(input: string): string {
  let s = input;

  // Identify incomplete links at the end and close them. A link destination
  // cannot hold a line break, so the match stops at one: this keeps a fence
  // closer appended below from being swallowed as the rest of the URL.
  const incompleteLinkMatch = s.match(/\[([^\]]*)\]\(([^)\r\n]*)$/);
  if (
    incompleteLinkMatch &&
    !unclosedFence(s.slice(0, incompleteLinkMatch.index))
  ) {
    s += ")";
  }

  // Handle code fences next: a closer is the same character, at least as
  // long as its opener, and has only spaces/tabs after it; an opener may
  // carry an info string. Mixed ``` and ~~~ blocks close with the marker
  // that is actually open.
  const openFence = unclosedFence(s);
  if (openFence) {
    s += `\n${openFence.indent}${openFence.marker}`;
  }

  // State-based parsing
  interface OpenElement {
    type: string;
    marker: string;
    position: number;
  }

  const openElements: OpenElement[] = [];
  const chars = Array.from(s);

  // First pass: identify code block boundaries and inline code to avoid processing their content
  const codeBlockRanges: Array<{ start: number; end: number }> = [];
  const inlineCodeRanges: Array<{ start: number; end: number }> = [];

  // Find code block ranges with the same fence rules as the pass above: a
  // fence of another character or a shorter one does not close the block.
  // `i` and the ranges count code points (chars is Array.from(s)), while
  // slice and search take UTF-16 offsets: map between the two first.
  const utf16Offset = [0];
  for (const char of chars) {
    utf16Offset.push(utf16Offset[utf16Offset.length - 1]! + char.length);
  }
  let openCodeFence: { start: number; marker: string } | null = null;

  for (let i = 0; i < chars.length; i++) {
    if (i === 0 || chars[i - 1] === "\n" || chars[i - 1] === "\r") {
      const lineStart = utf16Offset[i]!;
      const rest = s.slice(lineStart);
      const lineEndOffset = rest.search(/[\r\n]/);
      const line = lineEndOffset === -1 ? rest : rest.slice(0, lineEndOffset);
      const lineMatch = line.match(/^([ \t]*)(`{3,}|~{3,})([^\r\n]*)/);
      if (lineMatch && canBeFence(lineMatch[2]!, lineMatch[3]!)) {
        const marker = lineMatch[2]!;
        const lineLength = Array.from(line).length;
        if (!openCodeFence) {
          openCodeFence = { start: i, marker };
        } else if (
          /^[ \t]*$/.test(lineMatch[3]!) &&
          marker[0] === openCodeFence.marker[0] &&
          marker.length >= openCodeFence.marker.length
        ) {
          codeBlockRanges.push({
            start: openCodeFence.start,
            end: i + lineLength,
          });
          openCodeFence = null;
        }
        i += lineLength - 1;
      }
    }
  }

  // Find inline code ranges
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "`") {
      // Check if escaped
      let backslashCount = 0;
      for (let j = i - 1; j >= 0 && chars[j] === "\\"; j--) {
        backslashCount++;
      }
      if (backslashCount % 2 === 0) {
        // Not escaped - find the closing backtick
        for (let j = i + 1; j < chars.length; j++) {
          if (chars[j] === "`") {
            let closingBackslashCount = 0;
            for (let k = j - 1; k >= 0 && chars[k] === "\\"; k--) {
              closingBackslashCount++;
            }
            if (closingBackslashCount % 2 === 0) {
              inlineCodeRanges.push({ start: i, end: j + 1 });
              i = j;
              break;
            }
          }
        }
      }
    }
  }

  // Helper function to check if position is in code
  const isInCode = (pos: number): boolean => {
    return (
      codeBlockRanges.some((range) => pos >= range.start && pos < range.end) ||
      inlineCodeRanges.some((range) => pos >= range.start && pos < range.end)
    );
  };

  // Second pass: process markdown elements, skipping code regions
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    const nextChar = chars[i + 1];
    const prevChar = chars[i - 1];

    if (isInCode(i)) {
      continue;
    }

    // Handle brackets (but not if they're part of already-complete links)
    if (char === "[") {
      // Check if this is part of a complete link [text](url)
      let isCompleteLink = false;
      let bracketDepth = 1;
      let j = i + 1;

      // Find the matching ]
      while (j < chars.length && bracketDepth > 0) {
        if (chars[j] === "[" && !isInCode(j)) bracketDepth++;
        if (chars[j] === "]" && !isInCode(j)) bracketDepth--;
        j++;
      }

      // Check if followed by (
      if (bracketDepth === 0 && chars[j] === "(") {
        // Find the closing )
        let parenDepth = 1;
        j++;
        while (j < chars.length && parenDepth > 0) {
          if (chars[j] === "(" && !isInCode(j)) parenDepth++;
          if (chars[j] === ")" && !isInCode(j)) parenDepth--;
          j++;
        }
        if (parenDepth === 0) {
          isCompleteLink = true;
          i = j - 1;
          continue;
        }
      }

      // A closed bracket pair that is not a link (arr[0], a "[ ]" task item)
      // is complete text. Only a bracket with no matching "]" is still open.
      const hasMatchingClose = bracketDepth === 0;

      // This is a standalone bracket, treat as markdown
      if (!isCompleteLink && !hasMatchingClose) {
        const existingIndex = openElements.findIndex(
          (el) => el.type === "bracket",
        );
        if (existingIndex !== -1) {
          openElements.splice(existingIndex, 1);
        } else {
          openElements.push({ type: "bracket", marker: "[", position: i });
        }
      }
    }

    // Handle double emphasis first (**, __, ~~) - these take precedence
    else if (char === "*" && nextChar === "*") {
      const existingIndex = openElements.findIndex(
        (el) => el.type === "bold_star",
      );
      if (existingIndex !== -1) {
        openElements.splice(existingIndex, 1);
      } else {
        openElements.push({ type: "bold_star", marker: "**", position: i });
      }
      i++; // Skip next character
    } else if (char === "_" && nextChar === "_") {
      const existingIndex = openElements.findIndex(
        (el) => el.type === "bold_underscore",
      );
      if (existingIndex !== -1) {
        openElements.splice(existingIndex, 1);
      } else {
        openElements.push({
          type: "bold_underscore",
          marker: "__",
          position: i,
        });
      }
      i++; // Skip next character
    } else if (char === "~" && nextChar === "~") {
      const existingIndex = openElements.findIndex(
        (el) => el.type === "strike",
      );
      if (existingIndex !== -1) {
        openElements.splice(existingIndex, 1);
      } else {
        openElements.push({ type: "strike", marker: "~~", position: i });
      }
      i++; // Skip next character
    }

    // Handle single emphasis (*, _) - only if not part of double.
    // A marker can open when text follows it (or it ends the text after
    // whitespace) and can close when whitespace does not precede it, so
    // "2 * 3", "snake_case" and "foo_bar_" are left alone.
    else if (char === "*" && prevChar !== "*" && nextChar !== "*") {
      const canOpen = canOpenEmphasis(prevChar, nextChar);
      const canClose = !isWhitespace(prevChar) && prevChar !== undefined;
      const existingIndex = openElements.findIndex(
        (el) => el.type === "italic_star",
      );
      if (existingIndex !== -1 && canClose) {
        openElements.splice(existingIndex, 1);
      } else if (canOpen) {
        openElements.push({ type: "italic_star", marker: "*", position: i });
      }
    } else if (char === "_" && prevChar !== "_" && nextChar !== "_") {
      // Intraword underscore (snake_case) never opens or closes emphasis
      if (!(isWordChar(prevChar) && isWordChar(nextChar))) {
        const canOpen = canOpenEmphasis(prevChar, nextChar);
        const canClose = !isWhitespace(prevChar) && prevChar !== undefined;
        const existingIndex = openElements.findIndex(
          (el) => el.type === "italic_underscore",
        );
        if (existingIndex !== -1 && canClose) {
          openElements.splice(existingIndex, 1);
        } else if (canOpen) {
          openElements.push({
            type: "italic_underscore",
            marker: "_",
            position: i,
          });
        }
      }
    }
  }

  // Handle remaining unmatched backticks (outside of inline code ranges)
  let backtickCount = 0;
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "`" && !isInCode(i)) {
      backtickCount++;
    }
  }
  if (backtickCount % 2 === 1) {
    s += "`";
  }

  // Close remaining open elements in reverse order (LIFO stack semantics)
  openElements.sort((a, b) => b.position - a.position);

  const closers = openElements.map((el) => {
    switch (el.type) {
      case "bracket":
        return "]";
      case "bold_star":
        return "**";
      case "bold_underscore":
        return "__";
      case "strike":
        return "~~";
      case "italic_star":
        return "*";
      case "italic_underscore":
        return "_";
      default:
        return "";
    }
  });

  // Only spaces/tabs may follow a closing fence's marker, so closers for
  // prose before it go on a fresh line instead of on the fence line.
  const endsAtClosingFence =
    codeBlockRanges[codeBlockRanges.length - 1]?.end === chars.length;
  let result =
    closers.length > 0 && endsAtClosingFence
      ? `${s}\n${closers.join("")}`
      : s + closers.join("");

  // Handle parentheses ONLY if not inside code. If a fence is still open,
  // only the prose before its opener is completed, so the appended closing
  // fence keeps its line to itself. A backtick with no partner was closed
  // above, making the text after it inline code, so parens there are not
  // completed either.
  const hasUnpairedBacktick =
    chars.filter((char, i) => char === "`" && !isInCode(i)).length % 2 === 1;

  if (!hasUnpairedBacktick) {
    // While a fence is still open, only the prose before its opener is
    // completed, with any `)` inserted before that opening line.
    const fenceStart = openFence
      ? codeBlockRanges[codeBlockRanges.length - 1]?.start
      : undefined;
    let openParens = 0;
    let closeParens = 0;
    for (let i = 0; i < (fenceStart ?? chars.length); i++) {
      if (isInCode(i)) continue;
      if (chars[i] === "(") openParens++;
      else if (chars[i] === ")") closeParens++;
    }
    if (openParens > closeParens) {
      const missing = ")".repeat(openParens - closeParens);
      if (fenceStart !== undefined) {
        let insertAt = fenceStart;
        while (insertAt > 0) {
          const before = chars[insertAt - 1];
          if (before !== "\n" && before !== "\r") break;
          insertAt--;
        }
        // Inserting right after a closed fence's marker would make it
        // "~~~)"; put the parentheses on their own line before the block.
        const onClosedFence = codeBlockRanges.some(
          (range) => range.end === insertAt,
        );
        const offset = utf16Offset[onClosedFence ? fenceStart : insertAt]!;
        const text = onClosedFence ? `${missing}\n` : missing;
        result = result.slice(0, offset) + text + result.slice(offset);
      } else {
        // The prose `)` goes on a fresh line when the text ends at a
        // closing fence.
        if (closers.length === 0 && endsAtClosingFence) {
          result += "\n";
        }
        result += missing;
      }
    }
  }

  return result;
}

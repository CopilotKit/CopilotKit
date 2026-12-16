/**
 * Rehype plugin that renders the Text inline underline syntax
 * (`++text++`) as `<u>` elements. StreamMarkdown strips raw HTML, so
 * rewriting the source to `<u>` markup loses the underline; building
 * the element in the tree keeps it. Code and KaTeX output keep the
 * markers literal, and a marker without a closing partner (or with
 * whitespace touching it) stays literal, as in the inline tokenizer.
 */

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const UNDERLINE = /\+\+([^\s+](?:(?:[^+]|(?<!\+)\+(?!\+))*[^\s+])?)\+\+/g;

function isLiteral(node: HastNode): boolean {
  if (node.tagName === "code" || node.tagName === "pre") return true;
  const className = node.properties?.className;
  return Array.isArray(className) && className.includes("katex");
}

function splitText(value: string): HastNode[] {
  const out: HastNode[] = [];
  let last = 0;
  for (const match of value.matchAll(UNDERLINE)) {
    if (match.index > last) {
      out.push({ type: "text", value: value.slice(last, match.index) });
    }
    out.push({
      type: "element",
      tagName: "u",
      properties: {},
      children: [{ type: "text", value: match[1] }],
    });
    last = match.index + match[0].length;
  }
  if (last < value.length) {
    out.push({ type: "text", value: value.slice(last) });
  }
  return out;
}

/**
 * Pairs an opening `++` in one text node with a closing `++` in a later
 * sibling, wrapping everything between them in `<u>`. Markdown splits
 * inline nodes at emphasis, so `- ++hello **world**++` arrives as text,
 * strong, text; handling each text node alone would leave both markers
 * literal. Returns null when no sibling closes the pair.
 */
function pairAcrossSiblings(
  children: HastNode[],
  start: number,
  openIndex: number,
  closeFrom: number = start + 1,
): { nodes: HastNode[]; next: number } | null {
  const startValue = children[start].value ?? "";
  const afterOpen = startValue.slice(openIndex + 2);
  if (!afterOpen || /^\s/.test(afterOpen) || afterOpen.startsWith("+")) {
    return null;
  }
  // Only siblings at or after `closeFrom` may close the pair; nodes
  // before it are fragments of the opening node itself (see `walk`),
  // carried along as content so nothing between the markers is lost.
  for (let j = Math.max(start + 1, closeFrom); j < children.length; j++) {
    const sibling = children[j];
    if (sibling.type !== "text" || !sibling.value?.includes("++")) continue;
    const closeIndex = sibling.value.indexOf("++");
    const beforeClose = sibling.value.slice(0, closeIndex);
    // The closing marker must not have whitespace touching it; an empty
    // beforeClose is fine when an element sibling ends the content.
    if (/\s$/.test(beforeClose)) return null;
    const inner: HastNode[] = [{ type: "text", value: afterOpen }];
    inner.push(...children.slice(start + 1, j));
    if (beforeClose) inner.push({ type: "text", value: beforeClose });
    const nodes: HastNode[] = [];
    if (openIndex > 0) {
      nodes.push({ type: "text", value: startValue.slice(0, openIndex) });
    }
    nodes.push({
      type: "element",
      tagName: "u",
      properties: {},
      children: inner,
    });
    const rest = sibling.value.slice(closeIndex + 2);
    if (rest) nodes.push({ type: "text", value: rest });
    return { nodes, next: j + 1 };
  }
  return null;
}

function walk(node: HastNode, literal: boolean): void {
  if (!node.children) return;
  const keepLiteral = literal || isLiteral(node);
  for (const child of node.children) {
    if (child.type !== "text") walk(child, keepLiteral);
  }
  if (keepLiteral) return;
  // Work on a mutable copy: a crossed pair replaces the opening node
  // and every sibling it consumed, and the text after the closing
  // marker goes back into the list so its own markers are processed
  // too ("++a *b*++ and ++c++" underlines both phrases).
  const list = [...node.children];
  for (let i = 0; i < list.length; i++) {
    const child = list[i];
    if (child.type !== "text" || !child.value?.includes("++")) continue;
    // A pair fully inside this node wins; only a dangling opening marker
    // (no closing partner in the same node) pairs across siblings.
    const paired = splitText(child.value);
    const dangling = paired.findIndex(
      (part) => part.type === "text" && part.value?.includes("++"),
    );
    if (dangling === -1) {
      list.splice(i, 1, ...paired);
      i += paired.length - 1;
      continue;
    }
    const tail = paired[dangling].value ?? "";
    const openIndex = tail.indexOf("++");
    // The probe carries every fragment splitText produced, in order:
    // fragments after the dangling one ("++a ++b++ *c*++" splits into
    // "++a ", u("b"), " ") are content between the markers, and
    // dropping them would delete "b". Only the original siblings
    // after this node may close the pair.
    const probe: HastNode[] = [...paired, ...list.slice(i + 1)];
    const crossed = pairAcrossSiblings(probe, dangling, openIndex, paired.length);
    if (!crossed) {
      list.splice(i, 1, ...paired);
      i += paired.length - 1;
      continue;
    }
    const prefix = paired.slice(0, dangling);
    const remaining = probe.slice(crossed.next);
    list.splice(i, list.length - i, ...prefix, ...crossed.nodes, ...remaining);
    // Step over the prefix and the crossed nodes, but not over a
    // trailing remainder text node: it still needs marker processing,
    // and it may itself dangle into the remaining siblings.
    const last = crossed.nodes[crossed.nodes.length - 1];
    i += prefix.length + crossed.nodes.length - (last?.type === "text" ? 2 : 1);
  }
  node.children = list;
}

export function rehypeUnderline(): (tree: HastNode) => void {
  return (tree) => walk(tree, false);
}

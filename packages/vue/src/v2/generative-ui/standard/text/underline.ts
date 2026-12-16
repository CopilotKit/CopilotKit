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

function walk(node: HastNode, literal: boolean): void {
  if (!node.children) return;
  const keepLiteral = literal || isLiteral(node);
  const out: HastNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && !keepLiteral && child.value?.includes("++")) {
      out.push(...splitText(child.value));
    } else {
      walk(child, keepLiteral);
      out.push(child);
    }
  }
  node.children = out;
}

export function rehypeUnderline(): (tree: HastNode) => void {
  return (tree) => walk(tree, false);
}

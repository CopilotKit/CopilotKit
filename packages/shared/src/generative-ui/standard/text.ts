import { z } from "zod";
import { CHILDREN_SLOT, sizeValue, weightProp } from "./layout";
import { TEXT_COLORS, TEXT_SIZES, TITLE_SIZES, WEIGHTS } from "./tokens";

// ---- Schemas ----

const colorProp = z
  .string()
  .optional()
  .describe(`One of ${TEXT_COLORS.join("|")} or a CSS color`);
const fontWeight = z.enum(WEIGHTS).optional();
const textAlign = z.enum(["start", "center", "end"]).optional();

const typographyProps = {
  color: colorProp,
  fontWeight,
  textAlign,
  italic: z.boolean().optional(),
  truncate: z.boolean().optional(),
  maxLines: z.number().optional(),
  tabularNums: z.boolean().optional(),
  width: sizeValue.optional(),
};

export const typographySchema = z.object(typographyProps);
export const titleSchema = z.object({
  ...typographyProps,
  text: z.string().describe("Heading text"),
  size: z.enum(TITLE_SIZES).optional().describe('Default "md"'),
  strong: z.boolean().optional().describe("Default true"),
});
export const textSchema = z.object({
  ...typographyProps,
  weight: weightProp,
  variant: z
    .enum(["body", "caption"])
    .optional()
    .describe(
      'A2UI basic-catalog variant. "caption" renders like Caption; default "body"',
    ),
  text: z
    .union([z.string(), z.number()])
    .optional()
    .describe("Text with inline markdown. A bound number shows as text"),
  size: z.enum(TEXT_SIZES).optional().describe('Default "md"'),
  fontSize: sizeValue
    .optional()
    .describe("Pixels when a number. Wins over size"),
  lineHeight: z
    .union([z.number(), z.string()])
    .optional()
    .describe("A unitless ratio, or CSS"),
  minLines: z
    .number()
    .optional()
    .describe("Reserves the height of this many lines"),
  strong: z.boolean().optional().describe("Default false"),
  underline: z.boolean().optional(),
  lineThrough: z.boolean().optional(),
  inline: z.boolean().optional(),
  preserveWhitespace: z.boolean().optional(),
  highlight: z
    .union([z.enum(["green", "orange", "pink"]), z.boolean()])
    .optional(),
});
export const CAPTION_SIZES = ["sm", "md", "lg"] as const;
export const captionSchema = z.object({
  text: z.union([z.string(), z.number()]).describe("Caption text"),
  color: colorProp,
  size: z.enum(CAPTION_SIZES).optional().describe('Default "lg"'),
  fontWeight: fontWeight.describe('Default "normal"'),
  textAlign,
  truncate: z.boolean().optional(),
  maxLines: z.number().optional(),
});
export const labelSchema = z.object({
  text: z.union([z.string(), z.number()]).describe("Label text"),
  htmlFor: z.string().optional(),
  color: colorProp,
  size: z.enum(TEXT_SIZES).optional().describe('Default "sm"'),
  fontWeight: fontWeight.describe('Default "medium"'),
  textAlign,
  truncate: z.boolean().optional(),
  width: sizeValue.optional(),
});
export const boldSchema = z.object({ text: z.string(), fontWeight });
export const inlineTextSchema = z.object({ text: z.string() });
export const blockquoteSchema = z.object({
  text: z.string().describe("The quoted text, with inline markdown"),
});
export const BADGE_SIZES = ["sm", "md", "lg"] as const;
export const badgeSchema = z.object({
  label: z.string().describe("Badge text"),
  color: z
    .enum(["secondary", "success", "danger", "warning", "info", "discovery"])
    .optional()
    .describe('Default "secondary"'),
  size: z.enum(BADGE_SIZES).optional().describe('Default "md"'),
  pill: z.boolean().optional().describe("Default true"),
  variant: z
    .enum(["soft", "solid", "outline"])
    .optional()
    .describe('Default "soft"'),
  fontWeight: fontWeight.describe('Default "medium"'),
  maxWidth: sizeValue.optional(),
  padding: sizeValue.optional(),
});
export const codeSchema = z.object({
  text: z.string().describe("Source code"),
  language: z.string().optional(),
});
export const markdownSchema = z.object({
  text: z.string().describe("Markdown source"),
  streaming: z.boolean().optional().describe("Default false"),
});
export const mathSchema = z.object({
  value: z.string().describe("TeX source"),
  block: z.boolean().optional().describe("Default false"),
});
export const shimmerSchema = z.object({
  ...typographyProps,
  text: z.string(),
  size: z.enum(TEXT_SIZES).optional().describe('Default "md"'),
  lineThrough: z.boolean().optional(),
});
export const linkSchema = z.object({
  text: z.string().describe("Link text"),
  href: z.string().describe("URL"),
  title: z.string().optional(),
});

/**
 * The standard text components, without their framework components.
 *
 * - Text has a "multiple" `children` slot. The children render inline
 *   after the text.
 * - Tooltip has two "single" slots: `trigger` and `content`.
 * - Link is a plain link. It opens http, https and mailto URLs only.
 */
export const textDeclarations = {
  Title: {
    description:
      'A heading in a Card or next to another component; a heading alone is markdown. Size "2xl" at most once per surface, "lg" for sections. "sm" is an h4, "md"/"lg" an h3 (default "md"), "xl" and up an h2. Bold unless strong is false.',
    props: titleSchema,
  },
  Text: {
    description:
      'Body text in a Card or next to another component; a paragraph alone is markdown outside the fence. Color "default" or "secondary". `text` takes inline markdown (**bold**, *italic*, ~~strike~~, ++underline++, `code`, [link](url)); a heading or list in `text` renders as block markdown, as in the A2UI basic catalog. `variant: "caption"` renders like Caption. `children` ids render inline after it, e.g. a Badge.',
    props: textSchema,
    slots: CHILDREN_SLOT,
  },
  Caption: {
    description:
      "Small secondary text: a hint under a control, or a label in a Row. `text` can have inline markdown.",
    props: captionSchema,
  },
  Label: {
    description: "The label of a form field.",
    props: labelSchema,
  },
  Bold: {
    description: "Bold inline text.",
    props: boldSchema,
  },
  Italic: {
    description: "Italic inline text.",
    props: inlineTextSchema,
  },
  Underline: {
    description: "Underlined inline text.",
    props: inlineTextSchema,
  },
  Strikethrough: {
    description: "Struck-through inline text.",
    props: inlineTextSchema,
  },
  Badge: {
    description:
      "A small status pill. Use the colors success, danger and warning only to show a status, not for decoration.",
    props: badgeSchema,
  },
  Blockquote: {
    description:
      "A block quotation with a line on the left. `text` can have inline markdown.",
    props: blockquoteSchema,
  },
  Code: {
    description: "A block of code in a monospace font.",
    props: codeSchema,
  },
  Markdown: {
    description:
      "A block of GitHub-flavored markdown. Use it only next to other components, for example in a table cell or next to a chart. Markdown alone goes outside the fence.",
    props: markdownSchema,
  },
  Math: {
    description:
      "A TeX math formula, typeset with KaTeX. Set block to true for a centered formula on its own line.",
    props: mathSchema,
  },
  ShimmerText: {
    description:
      "Text with a moving shimmer. It shows that something is loading or pending.",
    props: shimmerSchema,
  },
  Link: {
    description:
      "A link. Only http, https and mailto URLs work. It opens in a new tab.",
    props: linkSchema,
  },
  Tooltip: {
    description:
      "Shows `content` when the user points at or focuses `trigger`. `trigger`: one child id, a Text, Icon or Badge (not a Button or Link). `content`: one child id of short text, no links or buttons.",
    slots: { trigger: "single", content: "single" } as const,
  },
};

/**
 * Whether `text` contains block markdown a Text must not show raw: a
 * heading or a list item at the start of a line (the A2UI 1.0 basic
 * catalog puts both in Text, having dropped the h1-h5 variants).
 * Inline-only text stays on the inline renderer.
 *
 * @param text - The Text source.
 */
export function hasBlockMarkdown(text: string): boolean {
  return text
    .split(/\r?\n/)
    .some((line) => /^\s{0,3}#{1,6}\s+\S/.test(line) || /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line));
}

/**
 * Rewrites the Text inline underline syntax (`++text++`) as `<u>text</u>`
 * for block markdown renderers, which have no underline extension. Code
 * spans and fenced code keep the markers literal, and a marker without a
 * closing partner (or with whitespace touching it) stays literal, as in
 * the inline tokenizer. Link destinations (inline, reference and
 * autolink) are not prose, so markers inside them stay literal too;
 * the link label still underlines.
 *
 * @param text - The Text source.
 */
export function underlineToHtml(text: string): string {
  // `brackets` carries the open link labels across the code spans of one
  // plain chunk, so a label like "[`code`](url)" still counts as a link
  // when its "](" arrives in the segment after the code span.
  const rewriteSegment = (
    segment: string,
    state: { brackets: number },
  ): string => {
    // Park each link destination behind a placeholder while the prose
    // around it is rewritten, so an underline can still span a link.
    const parked: string[] = [];
    let marker = "\uE000";
    while (segment.includes(marker)) {
      marker = String.fromCodePoint(marker.codePointAt(0)! + 1);
    }
    const placeholder = new RegExp(`${marker}(\\d+)${marker}`, "g");
    const park = (value: string): string => {
      // A parked value can contain an earlier placeholder (an inline
      // destination spanning a reference definition). Expand it now, so
      // placeholders never nest and one restore pass at the end is
      // enough. Each placeholder occurs once in the source, so the
      // expansion stays linear.
      parked.push(
        value.replace(
          placeholder,
          (_match, index: string) => parked[Number(index)],
        ),
      );
      return `${marker}${parked.length - 1}${marker}`;
    };
    // Reference definitions: "[id]: destination \"title\"". The whole
    // destination-and-title tail is parked, not just the URL.
    const source = segment.replace(
      /(^|\n)([ ]{0,3}\[[^\]]+\]:[ \t]*)(<[^<>\n]*>|\S+)([ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?/g,
      (_match, lead: string, label: string, dest: string, title?: string) =>
        `${lead}${label}${park(dest + (title ?? ""))}`,
    );
    // Match parentheses in one forward pass. A destination then ends at
    // the precomputed match of its "(", so an unclosed "](" never makes
    // the scan restart over the rest of the text: "](".repeat(20000)
    // stays linear instead of quadratic. A quote only opens a title
    // inside parentheses and after whitespace; an apostrophe inside the
    // URL itself does not, and parentheses inside a title do not count.
    const closeParen = new Map<number, number>();
    const openParens: number[] = [];
    let quote = "";
    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (ch === "\\") {
        i++;
      } else if (quote) {
        if (ch === quote) quote = "";
      } else if (
        (ch === '"' || ch === "'") &&
        openParens.length > 0 &&
        /[\s(]/.test(source[i - 1] ?? "")
      ) {
        quote = ch;
      } else if (ch === "(") {
        openParens.push(i);
      } else if (ch === ")") {
        const open = openParens.pop();
        if (open !== undefined) closeParen.set(open, i);
      }
    }
    // One forward scan parks autolinks and the destinations of real
    // links. A "](" only starts a destination while a "[" label is
    // still open; a literal "](" with no opening bracket is prose, so
    // "- literal ](++yes++)" underlines. An autolink inside a
    // destination ("[link](<https://example.com/page>)") is part of
    // that destination and is never parked on its own, so no
    // placeholder can nest inside another.
    const out: string[] = [];
    const autolink = /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*>/y;
    let start = 0;
    const flush = (end: number): void => {
      if (end > start) out.push(source.slice(start, end));
    };
    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (ch === "\\") {
        i++;
      } else if (ch === "[") {
        state.brackets++;
      } else if (ch === "]") {
        const end =
          source[i + 1] === "(" && state.brackets > 0
            ? closeParen.get(i + 1)
            : undefined;
        if (end !== undefined) {
          state.brackets--;
          flush(i + 1);
          out.push(park(source.slice(i + 1, end + 1)));
          i = end;
          start = end + 1;
        } else if (state.brackets > 0) {
          state.brackets--;
        }
      } else if (ch === "<") {
        autolink.lastIndex = i;
        const match = autolink.exec(source);
        if (match) {
          flush(i);
          out.push(park(match[0]));
          i += match[0].length - 1;
          start = i + 1;
        }
      }
    }
    flush(source.length);
    const prose = out
      .join("")
      .replace(
        /\+\+([^\s+](?:(?:[^+]|(?<!\+)\+(?!\+))*[^\s+])?)\+\+/g,
        "<u>$1</u>",
      );
    return prose.replace(
      placeholder,
      (_match, index: string) => parked[Number(index)],
    );
  };
  const rewrite = (part: string): string => {
    const state = { brackets: 0 };
    return part
      .split(/(``[\s\S]*?``|`[^`]*`)/g)
      .map((segment, index) =>
        index % 2 === 1 ? segment : rewriteSegment(segment, state),
      )
      .join("");
  };
  // Fenced code is protected line by line, following CommonMark: a fence
  // closes only on a line with the same fence character, at least as many
  // of them as the opener, and nothing but whitespace after. A line like
  // "~~~not-a-close" or a three-backtick line inside a four-backtick
  // fence therefore stays code.
  let fence: { marker: string; length: number } | null = null;
  const out: string[] = [];
  let plain: string[] = [];
  const flush = (): void => {
    if (plain.length > 0) {
      out.push(rewrite(plain.join("\n")));
      plain = [];
    }
  };
  for (const line of text.split("\n")) {
    if (fence) {
      const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (
        close &&
        close[1][0] === fence.marker &&
        close[1].length >= fence.length
      ) {
        fence = null;
      }
      out.push(line);
      continue;
    }
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (open && !(open[1][0] === "`" && line.includes("`", open[0].length))) {
      flush();
      fence = { marker: open[1][0], length: open[1].length };
      out.push(line);
      continue;
    }
    plain.push(line);
  }
  flush();
  return out.join("\n");
}

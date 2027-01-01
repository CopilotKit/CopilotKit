import { SLACK_LIMITS } from "./render/budget.js";

/**
 * Slack control tokens that notify more than one person: `<!channel>`,
 * `<!here>`, `<!everyone>`, `<!group>` and `<!subteam^ID>`. User mentions
 * (`<@U…>`) and other `<!…` text (`<!date^…>`, `<!DOCTYPE html>`) don't match.
 */
const CHANNEL_MENTION =
  /<(?=!(?:(?:channel|here|everyone|group)\b|subteam\^))/gi;

/** A trailing `<` or `<!…` that later text could still complete to a token. */
const UNFINISHED_MENTION = /<(?:![a-z]{0,8})?$/i;

/**
 * Turn channel-wide mentions into plain text by replacing their `<` with `‹`.
 *
 * A look-alike character instead of `&lt;`, because it keeps the text length
 * (so Slack's limits and the streamed offsets still hold) and reads the same
 * in `mrkdwn`, in streamed `markdown_text` and inside code.
 */
export function neutralizeChannelMentions(text: string): string {
  return text.replace(CHANNEL_MENTION, "‹");
}

/** A code fence or inline code. The group keeps the code in `split()`. */
const CODE = /(```[\s\S]*?```|(?<![\w`])`[^`\n]+`(?![\w`]))/;

/**
 * The `@` of a plain `@channel`, `@here` or `@everyone`, but not inside an
 * e-mail address or a longer word (`@channels-team`).
 */
const PLAIN_MENTION =
  /(?<![\p{L}\p{N}])@(?=(?:channel|here|everyone)(?![\p{L}\p{N}]|[-_][\p{L}\p{N}]))/iu;

/** {@link PLAIN_MENTION}, but not inside a URL path. */
const PLAIN_MENTION_OUTSIDE_URL = new RegExp(
  `${PLAIN_MENTION.source}(?<!https?:\\/\\/[^\\s<>|]*[/=]@)`,
  "giu",
);

/** A `<…>` token (matched first, so it is skipped), or a bare URL. */
const TOKEN_OR_URL = /<[^<>]*>?|https?:\/\/[\p{L}\p{N}][^\s<>|`‹＠]*/giu;

/** Block properties whose text objects have a limit below `sectionText`. */
const TEXT_LIMITS = new Map<string, number>([
  ["title", SLACK_LIMITS.cardTitle],
  ["subtitle", SLACK_LIMITS.cardTitle],
  ["body", SLACK_LIMITS.cardBody],
  ["fields", SLACK_LIMITS.fieldText],
]);

/**
 * Keep Slack from turning plain channel-wide mentions in a `mrkdwn` text
 * object into real ones. Outside code their `@` becomes a full-width `＠`.
 *
 * Slack does the same inside code, where the text must stay copyable, so such
 * a text object is sent `verbatim`. Slack then no longer links bare URLs, so
 * they are written as explicit links, if the text stays within Slack's `limit`.
 */
function neutralizePlainMentions(
  text: string,
  limit: number,
): { text: string; verbatim?: true } {
  // Odd parts are code.
  const parts = text
    .split(CODE)
    .map((part, i) =>
      i % 2 ? part : part.replace(PLAIN_MENTION_OUTSIDE_URL, "＠"),
    );
  const plain = parts.join("");
  if (!parts.some((part, i) => i % 2 && PLAIN_MENTION.test(part))) {
    return { text: plain };
  }
  const linked = parts
    .map((part, i) => (i % 2 ? part : part.replace(TOKEN_OR_URL, linkUrl)))
    .join("");
  return { text: linked.length <= limit ? linked : plain, verbatim: true };
}

/** `url` as an explicit Slack link, without punctuation that follows it. */
function linkUrl(match: string): string {
  if (match.startsWith("<")) return match;
  let url = match;
  while (
    /[.,;:!?'"*_~]$/.test(url) ||
    (url.endsWith(")") && url.split(")").length > url.split("(").length)
  ) {
    url = url.slice(0, -1);
  }
  return `<${url}>${match.slice(url.length)}`;
}

/** `text` without a trailing part that may be the start of a mention. */
export function withoutUnfinishedMention(text: string): string {
  return text.replace(UNFINISHED_MENTION, "");
}

/**
 * Apply {@link neutralizeChannelMentions} to a message payload: its top-level
 * `text` and every `mrkdwn` / `markdown` text in its blocks. Literal text
 * (`plain_text`, `raw_text`, `rich_text`) is not parsed by Slack and is kept.
 *
 * In `mrkdwn` text objects, plain `@channel`, `@here` and `@everyone` are
 * neutralized too, unless `verbatim` already keeps Slack from parsing them.
 */
export function neutralizePayloadMentions<T>(payload: T): T {
  return visit(payload) as T;
}

function visit(
  value: unknown,
  limit: number = SLACK_LIMITS.sectionText,
): unknown {
  if (Array.isArray(value)) return value.map((item) => visit(item, limit));
  if (typeof value !== "object" || value === null) return value;
  const { type, verbatim } = value as { type?: unknown; verbatim?: unknown };
  const parsed = type === undefined || type === "mrkdwn" || type === "markdown";
  const result: Record<string, unknown> = Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      parsed && key === "text" && typeof entry === "string"
        ? neutralizeChannelMentions(entry)
        : visit(entry, TEXT_LIMITS.get(key)),
    ]),
  );
  return type === "mrkdwn" &&
    verbatim !== true &&
    typeof result.text === "string"
    ? { ...result, ...neutralizePlainMentions(result.text, limit) }
    : result;
}

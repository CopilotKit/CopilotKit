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

/**
 * Code (matched first, so it is skipped), or the `@` of a plain `@channel`,
 * `@here` or `@everyone`. The `@` doesn't count inside an e-mail address, a
 * longer word (`@channels-team`) or a URL path.
 */
const CODE_OR_PLAIN_MENTION =
  /```[\s\S]*?```|(?<![\w`])`[^`\n]+`(?![\w`])|@(?=(?:channel|here|everyone)(?![\p{L}\p{N}]|[-_][\p{L}\p{N}]))(?<!(?:[\p{L}\p{N}]|https?:\/\/[^\s<>|]*[/=])@)/giu;

/**
 * Replace the `@` of plain channel-wide mentions with the full-width `＠`.
 * Slack turns these words into mentions in `mrkdwn` text objects. `verbatim`
 * would stop that too, but then bare URLs are no longer links.
 */
function neutralizePlainMentions(text: string): string {
  return text.replace(CODE_OR_PLAIN_MENTION, (match) =>
    match === "@" ? "＠" : match,
  );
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

function visit(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(visit);
  if (typeof value !== "object" || value === null) return value;
  const { type, verbatim } = value as { type?: unknown; verbatim?: unknown };
  const parsed = type === undefined || type === "mrkdwn" || type === "markdown";
  const plainWords = type === "mrkdwn" && verbatim !== true;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      if (!parsed || key !== "text" || typeof entry !== "string") {
        return [key, visit(entry)];
      }
      const text = neutralizeChannelMentions(entry);
      return [key, plainWords ? neutralizePlainMentions(text) : text];
    }),
  );
}

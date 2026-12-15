// The render report of a Compose surface. The `compose_ui` tool of the
// runtime returns `{ "standard-ui": [messages], "compose": { ... } }`. The
// `standard-ui` messages become a surface in the chat. After that surface
// renders, the client sends one snapshot of it to Compose, with the report
// token of the generation.
import type { Message } from "@ag-ui/client";
import { logger } from "@copilotkit/shared";
import { isRecord } from "@copilotkit/shared/generative-ui";

/** The key of the Compose info in a tool result. */
const COMPOSE_KEY = "compose";

/**
 * The largest `html` of a render report, in UTF-8 bytes (3 MB). Compose
 * rejects a larger one, so the client does not send it.
 */
export const MAX_COMPOSE_REPORT_HTML_BYTES = 3 * 1024 * 1024;

/** Where to send the render report of a generation, and the token to send. */
export interface ComposeReportTarget {
  token: string;
  url: string;
}

/** The `compose` member of a `compose_ui` tool result. */
export interface ComposeInfo {
  generationId: string;
  surfaceId: string;
  /** Missing when Compose does not want a render report for the generation. */
  report?: ComposeReportTarget;
}

/** The part of a render report that comes from the rendered element. */
export interface ComposeRenderSnapshot {
  /** The `outerHTML` of the element. */
  html: string;
  /** The width of the element, in CSS pixels. */
  width: number;
  /** The height of the element, in CSS pixels. */
  height: number;
}

/** The generations that already have a report, sent or tried. */
const reportedGenerations = new Set<string>();

/** Parses `content` when it is a JSON string. Gives `undefined` for text that is not JSON. */
function parseContent(content: unknown) {
  if (typeof content !== "string") return content;
  try {
    return JSON.parse(content) as unknown;
  } catch {
    // Most tool results are plain text, not JSON. They hold no Compose info.
    return undefined;
  }
}

/** The report target in `value`, or `undefined` when it is not one. */
function readReportTarget(value: unknown) {
  if (!isRecord(value)) return undefined;
  const { token, url } = value;
  if (typeof token !== "string" || typeof url !== "string") return undefined;
  return { token, url };
}

/**
 * Reads the Compose info of a tool result.
 *
 * ```ts
 * const info = readComposeInfo(toolMessage.content);
 * ```
 *
 * @param toolMessageContent The content of a tool message: a JSON string or
 *   the parsed value.
 * @returns The `compose` member, or `null` when the content has no valid
 *   one. A `report` that is not valid is left out.
 */
export function readComposeInfo(toolMessageContent: unknown) {
  const value = parseContent(toolMessageContent);
  if (!isRecord(value)) return null;
  const compose = value[COMPOSE_KEY];
  if (!isRecord(compose)) return null;
  const { generationId, surfaceId } = compose;
  if (typeof generationId !== "string" || typeof surfaceId !== "string") {
    return null;
  }
  const report = readReportTarget(compose.report);
  const info: ComposeInfo =
    report === undefined
      ? { generationId, surfaceId }
      : { generationId, surfaceId, report };
  return info;
}

/**
 * Finds the Compose info of a surface in the messages of a thread. It reads
 * each tool message and gives the info whose `surfaceId` is `surfaceId`.
 *
 * ```ts
 * const info = findComposeInfo(agent.messages, content.surfaceId);
 * ```
 *
 * @param messages The messages of the thread.
 * @param surfaceId The id of the surface.
 * @returns The Compose info, or `null` when no tool result made the surface.
 */
export function findComposeInfo(
  messages: readonly Message[],
  surfaceId: string,
) {
  for (const message of messages) {
    if (message.role !== "tool") continue;
    // Only a JSON string can hold the Compose info. The check skips the
    // parse for the other tool results.
    const mightHoldCompose =
      typeof message.content === "string" &&
      message.content.includes(`"${COMPOSE_KEY}"`);
    if (!mightHoldCompose) continue;
    const info = readComposeInfo(message.content);
    if (info !== null && info.surfaceId === surfaceId) return info;
  }
  return null;
}

/** The UTF-8 size of `text`, in bytes. */
function utf8Bytes(text: string) {
  return new TextEncoder().encode(text).byteLength;
}

/** The user agent of the browser, when there is one. */
function userAgent() {
  return typeof navigator === "undefined" ? undefined : navigator.userAgent;
}

/** Options of {@link sendComposeRenderReport}. */
export interface SendComposeRenderReportOptions {
  /** The Compose info of the surface, from {@link findComposeInfo}. */
  info: ComposeInfo;
  /** The html and size of the rendered surface. */
  snapshot: ComposeRenderSnapshot;
  /** The fetch to use. The default is the global `fetch`. */
  fetch?: typeof fetch;
}

/**
 * Sends the render report of a Compose surface. It posts the snapshot to
 * `info.report.url` with the report token, one time for each generation.
 * It never throws: it logs a failure and gives `"failed"`.
 *
 * ```ts
 * const rect = card.getBoundingClientRect();
 * await sendComposeRenderReport({
 *   info,
 *   snapshot: { html: card.outerHTML, width: rect.width, height: rect.height },
 * });
 * ```
 *
 * @param options.info The Compose info of the surface.
 * @param options.snapshot The html and size of the rendered surface.
 * @param options.fetch A fetch to use in place of the global one.
 * @returns A {@link ComposeReportResult} that tells what happened.
 */
export async function sendComposeRenderReport({
  info,
  snapshot,
  fetch: send = fetch,
}: SendComposeRenderReportOptions) {
  const { report, generationId } = info;
  if (report === undefined) return "no-report";
  if (reportedGenerations.has(generationId)) return "duplicate";
  reportedGenerations.add(generationId);
  if (utf8Bytes(snapshot.html) > MAX_COMPOSE_REPORT_HTML_BYTES) {
    logger.warn(
      `[CopilotKit] Compose render report skipped for generation ${generationId}: the html is over 3 MB.`,
    );
    return "too-large";
  }
  const body = {
    ...snapshot,
    capturedAt: new Date().toISOString(),
    userAgent: userAgent(),
  };
  try {
    const response = await send(report.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${report.token}`,
      },
      body: JSON.stringify(body),
    });
    if (response.ok) return "sent";
    logger.warn(
      `[CopilotKit] Compose render report failed for generation ${generationId} with status ${response.status}.`,
    );
    return "failed";
  } catch (error) {
    logger.warn(
      `[CopilotKit] Compose render report failed for generation ${generationId}: the request did not reach the server.`,
      error,
    );
    return "failed";
  }
}

/**
 * What {@link sendComposeRenderReport} did:
 *
 * - `sent`: Compose accepted the report.
 * - `no-report`: the generation has no report target. Nothing was sent.
 * - `duplicate`: a report for the generation was already sent or tried.
 * - `too-large`: the html is over {@link MAX_COMPOSE_REPORT_HTML_BYTES}.
 * - `failed`: the request failed, or Compose answered with a status that is not 2xx.
 */
export type ComposeReportResult = Awaited<
  ReturnType<typeof sendComposeRenderReport>
>;

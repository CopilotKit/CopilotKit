import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@ag-ui/client";
import { logger } from "@copilotkit/shared";
import {
  MAX_COMPOSE_REPORT_HTML_BYTES,
  findComposeInfo,
  readComposeInfo,
  sendComposeRenderReport,
} from "../compose-report";
import type { ComposeInfo } from "../compose-report";

const REPORT = {
  token: "secret-token",
  url: "https://compose.test/generations/g/render",
};

const SNAPSHOT = { html: "<div>Offer</div>", width: 320, height: 180 };

/** A `compose_ui` tool result, as the runtime sends it. */
function composeResult(compose: Record<string, unknown>) {
  return JSON.stringify({ "standard-ui": [], compose });
}

function toolMessage(id: string, content: string): Message {
  return { id, role: "tool", toolCallId: `call-${id}`, content };
}

/** A fetch for the HTTP boundary that answers with `status`. */
function fakeFetch(status = 204) {
  return vi.fn<typeof fetch>(async () => new Response(null, { status }));
}

let nextGeneration = 0;
/** Compose info with a new generation id: reports are sent once per id. */
function composeInfo(overrides: Partial<ComposeInfo> = {}): ComposeInfo {
  nextGeneration += 1;
  return {
    generationId: `gen-${nextGeneration}`,
    surfaceId: "s1",
    report: REPORT,
    ...overrides,
  };
}

/** The url, headers and parsed body of the one request that `send` got. */
function onlyRequest(send: ReturnType<typeof fakeFetch>) {
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0]!;
  return {
    url,
    method: init?.method,
    headers: init?.headers,
    body: JSON.parse(String(init?.body)),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readComposeInfo", () => {
  it("reads the compose member of a JSON tool result", () => {
    const content = composeResult({
      generationId: "g1",
      surfaceId: "s1",
      report: REPORT,
    });

    expect(readComposeInfo(content)).toEqual({
      generationId: "g1",
      surfaceId: "s1",
      report: {
        token: "secret-token",
        url: "https://compose.test/generations/g/render",
      },
    });
  });

  it("reads a parsed result and leaves out a report that is not valid", () => {
    const content = {
      compose: { generationId: "g1", surfaceId: "s1", report: { token: 1 } },
    };

    expect(readComposeInfo(content)).toEqual({
      generationId: "g1",
      surfaceId: "s1",
    });
  });

  it("gives null for plain text, a result with no compose member, and compose with no generation id", () => {
    expect(readComposeInfo("It is sunny.")).toBeNull();
    expect(readComposeInfo(JSON.stringify({ "standard-ui": [] }))).toBeNull();
    expect(readComposeInfo(composeResult({ surfaceId: "s1" }))).toBeNull();
  });
});

describe("findComposeInfo", () => {
  it("gives the info of the tool result that made the surface", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "show offers" },
      toolMessage("t1", "plain text"),
      toolMessage("t2", composeResult({ generationId: "g1", surfaceId: "a" })),
      toolMessage("t3", composeResult({ generationId: "g2", surfaceId: "b" })),
    ];

    expect(findComposeInfo(messages, "b")).toEqual({
      generationId: "g2",
      surfaceId: "b",
    });
    expect(findComposeInfo(messages, "c")).toBeNull();
  });
});

describe("sendComposeRenderReport", () => {
  it("posts the snapshot with the report token, one time for each generation", async () => {
    const send = fakeFetch();
    const info = composeInfo();

    const first = await sendComposeRenderReport({
      info,
      snapshot: SNAPSHOT,
      fetch: send,
    });
    const second = await sendComposeRenderReport({
      info,
      snapshot: SNAPSHOT,
      fetch: send,
    });

    expect([first, second]).toEqual(["sent", "duplicate"]);
    const request = onlyRequest(send);
    expect(request.url).toBe("https://compose.test/generations/g/render");
    expect(request.method).toBe("POST");
    expect(request.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer secret-token",
    });
    expect(request.body).toMatchObject({
      html: "<div>Offer</div>",
      width: 320,
      height: 180,
    });
    expect(Number.isNaN(Date.parse(request.body.capturedAt))).toBe(false);
  });

  it("sends nothing when the generation has no report", async () => {
    const send = fakeFetch();

    const result = await sendComposeRenderReport({
      info: composeInfo({ report: undefined }),
      snapshot: SNAPSHOT,
      fetch: send,
    });

    expect(result).toBe("no-report");
    expect(send).not.toHaveBeenCalled();
  });

  it("sends html of exactly 3 MB and skips html over 3 MB in UTF-8 bytes", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const send = fakeFetch();
    const atLimit = "a".repeat(MAX_COMPOSE_REPORT_HTML_BYTES);
    // Fewer characters than the limit, but two bytes each in UTF-8.
    const overLimit = "é".repeat(MAX_COMPOSE_REPORT_HTML_BYTES / 2 + 1);

    const sent = await sendComposeRenderReport({
      info: composeInfo(),
      snapshot: { ...SNAPSHOT, html: atLimit },
      fetch: send,
    });
    const skipped = await sendComposeRenderReport({
      info: composeInfo(),
      snapshot: { ...SNAPSHOT, html: overLimit },
      fetch: send,
    });

    expect([sent, skipped]).toEqual(["sent", "too-large"]);
    expect(onlyRequest(send).body.html).toHaveLength(
      MAX_COMPOSE_REPORT_HTML_BYTES,
    );
  });

  it("gives failed and does not throw when the request fails or Compose refuses", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const offline = vi.fn<typeof fetch>(async () => {
      throw new TypeError("network down");
    });

    const unreachable = await sendComposeRenderReport({
      info: composeInfo(),
      snapshot: SNAPSHOT,
      fetch: offline,
    });
    const refused = await sendComposeRenderReport({
      info: composeInfo(),
      snapshot: SNAPSHOT,
      fetch: fakeFetch(403),
    });

    expect([unreachable, refused]).toEqual(["failed", "failed"]);
    const warnings = warn.mock.calls.map((call) => String(call[0]));
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("status 403");
    expect(warnings.join("\n")).not.toContain("secret-token");
  });
});

// The docs' channel demo booking proxy (shell-docs
// src/lib/early-access/demo-proxy.ts): input validation, the reader key its
// rate limits count under, and how it maps the website's answers. The
// website is a mocked fetch: nothing here reaches copilotkit.ai or Calendly.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type * as ProxyModule from "../../../shell-docs/src/lib/early-access/demo-proxy";

/** A fresh module, so each test starts with empty rate limits. */
async function loadProxy(): Promise<typeof ProxyModule> {
  vi.resetModules();
  return import("../../../shell-docs/src/lib/early-access/demo-proxy");
}

let lastOctet = 0;
/** A reader address no other request in the file uses. */
const readerIp = () => `198.51.100.${(lastOctet++ % 250) + 1}`;

const VALID = {
  channel: "whatsapp",
  startTime: "2026-12-02T17:00:00Z",
  name: "Jane Doe",
  email: "jane@acme.dev",
  company: "Acme",
  timeZone: "America/New_York",
};

function bookRequest(
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request("https://docs.test/api/channel-demo/book", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-real-ip": readerIp(),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function slotsRequest(channel: string, headers: Record<string, string> = {}) {
  return new Request(
    `https://docs.test/api/channel-demo/slots?channel=${channel}`,
    { headers: { "x-real-ip": readerIp(), ...headers } },
  );
}

/** Mocks the website's answer to every fetch, and records the requests. */
function website(answer: (url: string) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (url: URL | string, _init?: RequestInit) =>
    answer(String(url)),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const BOOKED = {
  ok: true,
  booking: {
    startTime: VALID.startTime,
    rescheduleUrl: "https://calendly.com/reschedulings/abc",
    cancelUrl: "https://calendly.com/cancellations/abc",
    hosts: ["Ada"],
  },
};

beforeEach(() => {
  vi.stubEnv("CHANNEL_DEMO_FIXTURE", "");
  vi.stubEnv("COPILOTKIT_WEBSITE_URL", "https://website.test");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("input validation", () => {
  test("refuses each malformed field by name, and never calls the website", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    const cases: [Record<string, unknown>, string | undefined][] = [
      [{ name: "" }, "name"],
      [{ name: "x".repeat(101) }, "name"],
      [{ email: "not-an-email" }, "email"],
      [{ email: `${"a".repeat(250)}@acme.dev` }, "email"],
      [{ company: "  " }, "company"],
      [{ building: "x".repeat(2000) }, "building"],
      [{ timeZone: "Mars/Base" }, "timeZone"],
      [{ channel: "telegram" }, undefined],
    ];
    for (const [change, field] of cases) {
      const response = await bookChannelDemo(
        bookRequest({ ...VALID, ...change }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        ok: false,
        code: "invalid_input",
        ...(field ? { field } : {}),
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a start time must be the website's own UTC form and a real date", async () => {
    const { bookChannelDemo } = await loadProxy();
    website(() => json(200, BOOKED));
    for (const startTime of [
      "2026-02-30T17:00:00Z", // no such day
      "2026-12-02T17:00:00+01:00",
      "2026-12-02T17:00Z",
      "2026-12-02T17:00:00.1234567890Z", // ten fraction digits
      "2026-12-02",
    ]) {
      const response = await bookChannelDemo(
        bookRequest({ ...VALID, startTime }),
      );
      expect(response.status, startTime).toBe(400);
    }
    for (const startTime of [
      "2026-12-02T17:00:00Z",
      "2026-12-02T17:00:00.123456789Z",
    ]) {
      const response = await bookChannelDemo(
        bookRequest({ ...VALID, startTime }),
      );
      expect(response.status, startTime).toBe(200);
    }
  });

  test("an over-long email never reaches the email pattern (no regex backtracking)", async () => {
    const { bookChannelDemo } = await loadProxy();
    // The pattern the freshly loaded proxy uses.
    const { EMAIL_PATTERN } =
      await import("../../../shell-docs/src/lib/early-access/booking");
    website(() => json(200, BOOKED));
    const patternTest = vi.spyOn(EMAIL_PATTERN, "test");
    // The spy sees the pattern check a valid email...
    expect((await bookChannelDemo(bookRequest(VALID))).status).toBe(200);
    expect(patternTest).toHaveBeenCalled();
    patternTest.mockClear();
    // ...but never one over the limit. Its body is under the 16 KB ceiling,
    // so the email's own length check is what refuses it.
    const body = JSON.stringify({ ...VALID, email: `a@${"a.".repeat(8100)}@` });
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(16_384);
    const response = await bookChannelDemo(bookRequest(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      ok: false,
      code: "invalid_input",
      field: "email",
    });
    expect(patternTest).not.toHaveBeenCalled();
  });

  test("a body over 16 KB is refused without parsing it", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    // Under 16K characters, over 16 KB: every é is two bytes.
    const body = JSON.stringify({ ...VALID, building: "é".repeat(9000) });
    expect(body.length).toBeLessThan(16_384);
    const response = await bookChannelDemo(bookRequest(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, code: "invalid_input" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a filled honeypot gets the generic refusal before any field is checked", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    const response = await bookChannelDemo(
      bookRequest({ ...VALID, name: "", kt_hp: "https://spam.example" }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, code: "invalid_input" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("requests that fail validation are throttled too", async () => {
    const { bookChannelDemo } = await loadProxy();
    website(() => json(200, BOOKED));
    const ip = readerIp();
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const response = await bookChannelDemo(
        bookRequest({ ...VALID, name: "" }, { "x-real-ip": ip }),
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 400)).toBe(true);
    expect(statuses.slice(30).every((s) => s === 429)).toBe(true);
  });
});

const headers = (h: Record<string, string>) => new Headers(h);

describe("reader key", () => {
  test("never reads x-forwarded-for", async () => {
    const { clientKey } = await loadProxy();
    const spoofed = headers({
      "x-real-ip": "203.0.113.7",
      "x-forwarded-for": "1.2.3.4, 203.0.113.7",
    });
    expect(clientKey(spoofed)).toBe("203.0.113.7");
    expect(clientKey(headers({ "x-forwarded-for": "1.2.3.4" }))).toBe(
      clientKey(headers({})),
    );
  });

  test("believes cf-connecting-ip only from a Cloudflare peer", async () => {
    const { clientKey } = await loadProxy();
    // A client that reaches the origin directly and claims to be someone else.
    expect(
      clientKey(
        headers({ "x-real-ip": "203.0.113.7", "cf-connecting-ip": "1.2.3.4" }),
      ),
    ).toBe("203.0.113.7");
    // Through Cloudflare (IPv4 and IPv6 edges): the reader Cloudflare names.
    expect(
      clientKey(
        headers({
          "x-real-ip": "162.158.10.20",
          "cf-connecting-ip": "1.2.3.4",
        }),
      ),
    ).toBe("1.2.3.4");
    expect(
      clientKey(
        headers({
          "x-real-ip": "2606:4700::6810:1",
          "cf-connecting-ip": "1.2.3.4",
        }),
      ),
    ).toBe("1.2.3.4");
    expect(
      clientKey(
        headers({
          "x-real-ip": "::ffff:104.16.0.1",
          "cf-connecting-ip": "1.2.3.4",
        }),
      ),
    ).toBe("1.2.3.4");
  });

  test("checks Cloudflare's published ranges", async () => {
    const { isCloudflareIp } = await loadProxy();
    expect(isCloudflareIp("173.245.48.1")).toBe(true);
    expect(isCloudflareIp("172.71.255.255")).toBe(true); // 172.64.0.0/13
    expect(isCloudflareIp("172.72.0.0")).toBe(false);
    expect(isCloudflareIp("2a06:98c7:ffff::1")).toBe(true); // 2a06:98c0::/29
    expect(isCloudflareIp("2a06:98c8::1")).toBe(false);
    expect(isCloudflareIp("203.0.113.7")).toBe(false);
  });

  test("counts an IPv6 reader by its /64", async () => {
    const { clientKey } = await loadProxy();
    const a = clientKey(headers({ "x-real-ip": "2001:db8:1:2:aaaa::1" }));
    const b = clientKey(
      headers({ "x-real-ip": "2001:0db8:0001:0002:ffff:ffff:ffff:ffff" }),
    );
    const c = clientKey(headers({ "x-real-ip": "2001:db8:1:3::1" }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  test("anything that isn't an address counts under one shared key", async () => {
    const { clientKey } = await loadProxy();
    const shared = clientKey(headers({}));
    expect(clientKey(headers({ "x-real-ip": "not an ip" }))).toBe(shared);
    expect(clientKey(headers({ "x-real-ip": "1".repeat(5000) }))).toBe(shared);
    expect(
      clientKey(
        headers({ "x-real-ip": "162.158.10.20", "cf-connecting-ip": "evil" }),
      ),
    ).not.toBe("evil");
  });
});

describe("booking through the website", () => {
  test("forwards the channel's event, ref and answer line, for work email only", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    const response = await bookChannelDemo(
      bookRequest({
        ...VALID,
        channel: "imessage",
        building: "Order questions",
      }),
    );
    expect(response.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://website.test/api/talk-to-engineer/book");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      // Every channel books the website's "Talk to an Engineer" event for
      // now; the channel rides in the answer line and the ref.
      event: "talk_to_engineer",
      ref: "docs_imessage_early_access",
      workEmailOnly: true,
      kt_hp: "",
      building: "Channel: iMessage (early access)\n\nOrder questions",
    });
  });

  test.each([
    [409, { ok: false, code: "slot_taken" }, 409, "slot_taken"],
    [429, "Too Many Requests", 429, "rate_limited"],
    [503, { ok: false, code: "provider_unavailable" }, 503, "unavailable"],
    [404, "not found", 503, "unavailable"],
    [500, { ok: false, code: "unknown" }, 502, "unconfirmed"],
    [502, { ok: false, code: "unknown" }, 502, "unconfirmed"],
  ] as const)(
    "maps a website %i to %i %s",
    async (websiteStatus, body, status, code) => {
      const { bookChannelDemo } = await loadProxy();
      website(() =>
        typeof body === "string"
          ? new Response(body, { status: websiteStatus })
          : json(websiteStatus, body),
      );
      const response = await bookChannelDemo(bookRequest(VALID));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ ok: false, code });
    },
  );

  // Only a 200 and a 400 have a body worth reading. Any other answer is
  // mapped from its status at once, and its body is dropped: one that
  // stalls must not hold the reader until the booking deadline.
  test.each([
    [409, 409, "slot_taken"],
    [429, 429, "rate_limited"],
    [503, 503, "unavailable"],
    [404, 503, "unavailable"],
    [500, 502, "unconfirmed"],
    [307, 502, "unconfirmed"],
    [202, 502, "unconfirmed"],
  ] as const)(
    "maps a website %i with a stalled body at once, to %i %s",
    async (websiteStatus, status, code) => {
      const { bookChannelDemo } = await loadProxy();
      const cancel = vi.fn();
      website(
        () =>
          new Response(new ReadableStream({ start() {}, cancel }), {
            status: websiteStatus,
          }),
      );
      const response = await Promise.race([
        bookChannelDemo(bookRequest(VALID)),
        new Promise<"stalled">((resolve) =>
          setTimeout(() => resolve("stalled"), 1000),
        ),
      ]);
      expect(response).not.toBe("stalled");
      if (response === "stalled") return;
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ ok: false, code });
      expect(cancel).toHaveBeenCalled();
    },
  );

  test("passes a work email refusal and a known field through", async () => {
    const { bookChannelDemo } = await loadProxy();
    website(() =>
      json(400, {
        ok: false,
        code: "invalid_input",
        field: "email",
        reason: "work_email_required",
      }),
    );
    expect(await (await bookChannelDemo(bookRequest(VALID))).json()).toEqual({
      ok: false,
      code: "invalid_input",
      field: "email",
      reason: "work_email_required",
    });
    website(() =>
      json(400, { ok: false, code: "invalid_input", field: "jobTitle" }),
    );
    expect(await (await bookChannelDemo(bookRequest(VALID))).json()).toEqual({
      ok: false,
      code: "invalid_input",
    });
  });

  test("a booking without https links reads as unconfirmed", async () => {
    const { bookChannelDemo } = await loadProxy();
    website(() =>
      json(200, {
        ...BOOKED,
        booking: { ...BOOKED.booking, rescheduleUrl: "javascript:alert(1)" },
      }),
    );
    const response = await bookChannelDemo(bookRequest(VALID));
    expect(response.status).toBe(502);
  });

  test.each([303, 307, 308])(
    "doesn't follow a %i with the reader's details, and reads it as unconfirmed",
    async (redirect) => {
      const { bookChannelDemo } = await loadProxy();
      const fetchMock = website(
        () =>
          new Response(null, {
            status: redirect,
            headers: { location: "https://elsewhere.test/book" },
          }),
      );
      const response = await bookChannelDemo(bookRequest(VALID));
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        ok: false,
        code: "unconfirmed",
      });
      // Manual: fetch hands back the redirect itself, so nothing is sent to it.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual");
      expect(console.error).toHaveBeenCalledWith(
        "[channel-demo] the website did not confirm a booking",
        { channel: "whatsapp", status: redirect },
      );
    },
  );

  test("a connection that never opened is unavailable, a timeout unconfirmed", async () => {
    const { bookChannelDemo } = await loadProxy();
    for (const code of [
      "ENOTFOUND",
      "ECONNREFUSED",
      "EAI_AGAIN",
      "UND_ERR_CONNECT_TIMEOUT",
    ]) {
      website(() => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error(code), { code }),
        });
      });
      const response = await bookChannelDemo(bookRequest(VALID));
      expect(response.status, code).toBe(503);
      expect(await response.json()).toEqual({ ok: false, code: "unavailable" });
    }
    website(() => {
      throw new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      );
    });
    const response = await bookChannelDemo(bookRequest(VALID));
    expect(response.status).toBe(502);
  });

  test("a website URL that isn't https books nothing and says so", async () => {
    for (const url of ["http://website.test", "not a url"]) {
      vi.stubEnv("COPILOTKIT_WEBSITE_URL", url);
      const { bookChannelDemo } = await loadProxy();
      const fetchMock = website(() => json(200, BOOKED));
      const response = await bookChannelDemo(bookRequest(VALID));
      expect(response.status, url).toBe(503);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  test("caps bookings across all readers at five a minute", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await bookChannelDemo(bookRequest(VALID))).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  test("a connection that never opened gives its shared booking slot back", async () => {
    const { bookChannelDemo } = await loadProxy();
    website(() => json(200, BOOKED));
    for (let i = 0; i < 4; i++) {
      expect((await bookChannelDemo(bookRequest(VALID))).status).toBe(200);
    }
    website(() => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("ECONNREFUSED"), {
          code: "ECONNREFUSED",
        }),
      });
    });
    const unavailable = await bookChannelDemo(bookRequest(VALID));
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      ok: false,
      code: "unavailable",
    });
    // Nothing reached the website, so one of the five is still free.
    website(() => json(200, BOOKED));
    expect((await bookChannelDemo(bookRequest(VALID))).status).toBe(200);
  });

  test("a reader over their own limit doesn't use up everyone's", async () => {
    const { bookChannelDemo } = await loadProxy();
    website(() => json(409, { ok: false, code: "slot_taken" }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      const ip = readerIp();
      for (let i = 0; i < 5; i++) {
        await bookChannelDemo(bookRequest(VALID, { "x-real-ip": ip }));
      }
      // A minute on, the shared window is clear; this reader's own isn't.
      vi.setSystemTime(start + 61_000);
      const own: number[] = [];
      for (let i = 0; i < 3; i++) {
        own.push(
          (await bookChannelDemo(bookRequest(VALID, { "x-real-ip": ip })))
            .status,
        );
      }
      expect(own).toEqual([429, 429, 429]);
      // Their refused tries took none of the five shared slots.
      const others: number[] = [];
      for (let i = 0; i < 5; i++) {
        others.push((await bookChannelDemo(bookRequest(VALID))).status);
      }
      expect(others).toEqual([409, 409, 409, 409, 409]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("open times", () => {
  test("tells no open times apart from a failed read", async () => {
    const { getChannelDemoTimes } = await loadProxy();
    website(() => json(200, { ok: true, slots: [], unavailable: [] }));
    expect(
      await (await getChannelDemoTimes(slotsRequest("sms"))).json(),
    ).toEqual({
      status: "unavailable",
      reason: "none",
      slots: [],
      unavailable: [],
    });
    website(() => json(503, { ok: false, reason: "slots_error" }));
    expect(
      await (await getChannelDemoTimes(slotsRequest("sms"))).json(),
    ).toEqual({
      status: "unavailable",
      reason: "error",
      slots: [],
      unavailable: [],
    });
  });

  test("keeps only the start times, and lets go of a failed answer's body", async () => {
    const { getChannelDemoTimes } = await loadProxy();
    website(() =>
      json(200, {
        ok: true,
        slots: [
          {
            startTime: "2026-12-02T17:00:00Z",
            startMs: 1,
            schedulingUrl: "https://calendly.com/x",
          },
        ],
      }),
    );
    expect(
      await (await getChannelDemoTimes(slotsRequest("rcs"))).json(),
    ).toEqual({
      status: "live",
      slots: [{ startTime: "2026-12-02T17:00:00Z" }],
      unavailable: [],
    });
    const cancel = vi.fn();
    website(
      () =>
        new Response(new ReadableStream({ start() {}, cancel }), {
          status: 400,
        }),
    );
    await getChannelDemoTimes(slotsRequest("rcs"));
    expect(cancel).toHaveBeenCalled();
  });

  test("gives each reader sixty reads a minute", async () => {
    const { getChannelDemoTimes } = await loadProxy();
    website(() => json(200, { ok: true, slots: [], unavailable: [] }));
    const ip = readerIp();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) {
      const response = await getChannelDemoTimes(
        slotsRequest("sms", { "x-real-ip": ip }),
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 60).filter((s) => s !== 200)).toEqual([]);
    expect(statuses[60]).toBe(429);
    // Another reader keeps their own.
    expect((await getChannelDemoTimes(slotsRequest("sms"))).status).toBe(200);
  });
});

describe("readers without a readable address", () => {
  // A request can arrive with no x-real-ip, or through a Cloudflare edge
  // that doesn't name the reader. Such readers can't be told apart, so none
  // of them has limits of their own: they share caps instead.
  const NO_ADDRESS_LINE =
    "[channel-demo] no readable client address; per-reader limits skipped";
  const CLOUDFLARE_EDGE = "162.158.10.20";
  const NO_TIMES = { ok: true, slots: [], unavailable: [] };

  let turn = 0;
  /**
   * `request` from a reader whose address can't be read: by turns, with no
   * x-real-ip, and through a Cloudflare edge that doesn't name the reader.
   */
  function fromUnknownReader(request: Request) {
    if (turn++ % 2 === 0) request.headers.delete("x-real-ip");
    else request.headers.set("x-real-ip", CLOUDFLARE_EDGE);
    return request;
  }

  test("aren't held to one reader's limit on booking requests", async () => {
    const { bookChannelDemo } = await loadProxy();
    website(() => json(200, BOOKED));
    // Past one reader's 30 a minute. These fail validation: nothing books.
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const response = await bookChannelDemo(
        fromUnknownReader(bookRequest({ ...VALID, name: "" })),
      );
      statuses.push(response.status);
    }
    expect(statuses.filter((s) => s !== 400)).toEqual([]);
  });

  test("aren't held to one reader's five bookings in ten minutes", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      // Two a minute, their share, for three minutes.
      const statuses: number[] = [];
      for (let minute = 0; minute < 3; minute++) {
        vi.setSystemTime(start + minute * 61_000);
        for (let i = 0; i < 2; i++) {
          const response = await bookChannelDemo(
            fromUnknownReader(bookRequest(VALID)),
          );
          statuses.push(response.status);
        }
      }
      expect(statuses.filter((s) => s !== 200)).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  test("book at most two a minute together", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      const answers: Response[] = [];
      for (let i = 0; i < 3; i++) {
        answers.push(
          await bookChannelDemo(fromUnknownReader(bookRequest(VALID))),
        );
      }
      expect(answers.map((a) => a.status)).toEqual([200, 200, 429]);
      expect(await answers[2].json()).toEqual({
        ok: false,
        code: "rate_limited",
      });
      const retryAfter = Number(answers[2].headers.get("Retry-After"));
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(60);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // A minute on, their two are free again.
      vi.setSystemTime(start + 61_000);
      const later: number[] = [];
      for (let i = 0; i < 2; i++) {
        later.push(
          (await bookChannelDemo(fromUnknownReader(bookRequest(VALID)))).status,
        );
      }
      expect(later).toEqual([200, 200]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("leave readers with an address three of the five bookings a minute", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    const unknown: number[] = [];
    for (let i = 0; i < 3; i++) {
      unknown.push(
        (await bookChannelDemo(fromUnknownReader(bookRequest(VALID)))).status,
      );
    }
    expect(unknown).toEqual([200, 200, 429]);
    // Readers with an address (each their own) still book the other three,
    // and then the five a minute across all readers are used up.
    const known: number[] = [];
    for (let i = 0; i < 4; i++) {
      known.push((await bookChannelDemo(bookRequest(VALID))).status);
    }
    expect(known).toEqual([200, 200, 200, 429]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  test("count toward the five a minute across all readers", async () => {
    const { bookChannelDemo } = await loadProxy();
    const fetchMock = website(() => json(200, BOOKED));
    const known: number[] = [];
    for (let i = 0; i < 4; i++) {
      known.push((await bookChannelDemo(bookRequest(VALID))).status);
    }
    expect(known).toEqual([200, 200, 200, 200]);
    // One of the five is left, and is all they get.
    const unknown: number[] = [];
    for (let i = 0; i < 2; i++) {
      unknown.push(
        (await bookChannelDemo(fromUnknownReader(bookRequest(VALID)))).status,
      );
    }
    expect(unknown).toEqual([200, 429]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  test("share one cap of 600 reads of the times a minute", async () => {
    const { getChannelDemoTimes } = await loadProxy();
    website(() => json(200, NO_TIMES));
    const statuses: number[] = [];
    for (let i = 0; i < 600; i++) {
      const response = await getChannelDemoTimes(
        fromUnknownReader(slotsRequest("sms")),
      );
      statuses.push(response.status);
    }
    expect(statuses.filter((s) => s !== 200)).toEqual([]);
    const capped = await getChannelDemoTimes(
      fromUnknownReader(slotsRequest("sms")),
    );
    expect(capped.status).toBe(429);
    expect(Number(capped.headers.get("Retry-After"))).toBeGreaterThan(0);
    // A reader with an address doesn't count toward it.
    expect((await getChannelDemoTimes(slotsRequest("sms"))).status).toBe(200);
  });

  test("are logged once, in a line without any address", async () => {
    const { bookChannelDemo, getChannelDemoTimes } = await loadProxy();
    website((url) => json(200, url.endsWith("/book") ? BOOKED : NO_TIMES));
    await getChannelDemoTimes(slotsRequest("sms"));
    await bookChannelDemo(bookRequest(VALID));
    expect(console.warn).not.toHaveBeenCalledWith(NO_ADDRESS_LINE);
    for (let i = 0; i < 2; i++) {
      await getChannelDemoTimes(fromUnknownReader(slotsRequest("sms")));
      await bookChannelDemo(fromUnknownReader(bookRequest(VALID)));
    }
    const lines = vi
      .mocked(console.warn)
      .mock.calls.filter(([line]) => line === NO_ADDRESS_LINE);
    expect(lines).toEqual([[NO_ADDRESS_LINE]]);
  });
});

// The fake-booking switch fails closed: on a production build it can't fake
// a booking, and it must not let one through either. 2026-11-26: a test run
// against `next start` with the switch set booked real meetings.
describe("the fake-booking switch on a production build", () => {
  const SLOT_OPEN = {
    ok: true,
    slots: [{ startTime: "2026-12-02T17:00:00Z" }],
    unavailable: [],
  };

  test("refuses both routes without any outbound call, and says so once", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CHANNEL_DEMO_FIXTURE", "1");
    const { bookChannelDemo, getChannelDemoTimes } = await loadProxy();
    const fetchMock = website((url) =>
      url.includes("/slots") ? json(200, SLOT_OPEN) : json(200, BOOKED),
    );
    const book = await bookChannelDemo(bookRequest(VALID));
    expect(book.status).toBe(503);
    expect(await book.json()).toEqual({ ok: false, code: "unavailable" });
    const times = await getChannelDemoTimes(slotsRequest("whatsapp"));
    expect(times.status).toBe(200);
    expect(await times.json()).toEqual({
      status: "unavailable",
      reason: "none",
      slots: [],
      unavailable: [],
    });
    await bookChannelDemo(bookRequest(VALID));
    expect(fetchMock).not.toHaveBeenCalled();
    const said = vi
      .mocked(console.warn)
      .mock.calls.filter(([line]) =>
        String(line).includes(
          "CHANNEL_DEMO_FIXTURE is set on a production build",
        ),
      );
    expect(said).toHaveLength(1);
    // No personal data in it.
    expect(JSON.stringify(said)).not.toMatch(/Jane|jane@|Acme/);
  });

  test("refuses for any truthy value, not only 1", async () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const value of ["true", "yes", "on", "2"]) {
      vi.stubEnv("CHANNEL_DEMO_FIXTURE", value);
      const { bookChannelDemo } = await loadProxy();
      const fetchMock = website(() => json(200, BOOKED));
      const book = await bookChannelDemo(bookRequest(VALID));
      expect(await book.json(), value).toEqual({
        ok: false,
        code: "unavailable",
      });
      expect(fetchMock, value).not.toHaveBeenCalled();
    }
  });

  test("without the switch, production books through the website as before", async () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const value of ["", "0", "false"]) {
      vi.stubEnv("CHANNEL_DEMO_FIXTURE", value);
      const { bookChannelDemo, getChannelDemoTimes } = await loadProxy();
      const fetchMock = website((url) =>
        url.includes("/slots") ? json(200, SLOT_OPEN) : json(200, BOOKED),
      );
      const book = await bookChannelDemo(bookRequest(VALID));
      expect(book.status, value).toBe(200);
      expect((await book.json()).ok, value).toBe(true);
      const times = await getChannelDemoTimes(slotsRequest("whatsapp"));
      expect((await times.json()).status, value).toBe("live");
      expect(fetchMock, value).toHaveBeenCalledTimes(2);
    }
  });

  test("in development, the switch still fakes bookings without the website", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("CHANNEL_DEMO_FIXTURE", "1");
      const { bookChannelDemo, getChannelDemoTimes } = await loadProxy();
      const fetchMock = website(() => json(200, BOOKED));
      const booking = bookChannelDemo(bookRequest(VALID));
      await vi.runAllTimersAsync();
      const book = await booking;
      expect(book.status).toBe(200);
      const body = await book.json();
      expect(body.ok).toBe(true);
      expect(body.booking.rescheduleUrl).toContain("channel-demo-fixture");
      const reading = getChannelDemoTimes(slotsRequest("whatsapp"));
      await vi.runAllTimersAsync();
      expect((await (await reading).json()).status).toBe("live");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

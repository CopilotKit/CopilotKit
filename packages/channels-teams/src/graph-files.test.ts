import { describe, it, expect, vi, afterEach } from "vitest";
import { incoming, mockHttps, publicDns } from "./attachment-test-helpers.js";
import { TeamsAdapter } from "./adapter.js";
import { buildChannelFileContentParts } from "./graph-files.js";
import type { GraphCredentials, ChannelMessageRef } from "./graph-files.js";

const creds: GraphCredentials = {
  clientId: "app-1",
  clientSecret: "secret",
  tenantId: "tenant-1",
};
const ref: ChannelMessageRef = {
  teamId: "team-1",
  channelId: "19:abc@thread.tacv2",
  messageId: "100",
  rootId: "100",
};

/** Answer the channel-drive checks so every referenced file is in the channel's drive. */
function channelDriveResponse(url: string): Response | undefined {
  if (url.includes("/filesFolder") || url.includes("/driveItem?")) {
    return Response.json({ parentReference: { driveId: "b!channel-drive" } });
  }
  return undefined;
}

/**
 * Route fetch by URL: the token endpoint, the Graph message read, and the
 * SharePoint download all hit different hosts/paths.
 */
function routeFetch(handlers: {
  message: { attachments?: unknown[] };
  download?: { ok?: boolean; status?: number; body?: Uint8Array };
}) {
  publicDns();
  mockHttps(() =>
    incoming(handlers.download?.body ?? "", handlers.download?.status ?? 200),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/oauth2/v2.0/token")) {
        return Response.json({ access_token: "tok", expires_in: 3600 });
      }
      const drive = channelDriveResponse(url);
      if (drive) return drive;
      return Response.json(handlers.message);
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("buildChannelFileContentParts (Graph)", () => {
  it("does not start a metadata request after token bytes exhaust the message budget", async () => {
    vi.resetModules();
    const { buildChannelFileContentParts: freshBuilder } =
      await import("./graph-files.js");
    const token = JSON.stringify({ access_token: "synthetic", expires_in: 0 });
    const fetch = vi.fn(async (url: string) =>
      url.includes("/oauth2/v2.0/token")
        ? new Response(token)
        : Response.json({ attachments: [] }),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await freshBuilder(ref, creds, {
      maxBytesPerMessage: Buffer.byteLength(token),
    });
    expect(result.parts).toEqual([]);
    expect(result.notes[0]).toContain("byte cap");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("downloads a Graph redirect without sending its bearer to the file host", async () => {
    publicDns();
    const request = mockHttps((options) => {
      if (request.mock.calls.length === 1) {
        expect(options.hostname).toBe("graph.microsoft.com");
        expect(options.path).toMatch(
          /^\/v1\.0\/shares\/u!.*\/driveItem\/content$/,
        );
        expect(options.headers).toHaveProperty("Authorization", "Bearer tok");
        return incoming("", 302, {
          location: "https://download.files.1drv.com/file?sig=private",
        });
      }
      expect(options.hostname).toBe("download.files.1drv.com");
      expect(options.headers).not.toHaveProperty("Authorization");
      return incoming("a,b\n1,2");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, options: RequestInit) => {
        expect(options.redirect).toBe("error");
        expect(options.signal).toBeInstanceOf(AbortSignal);
        if (url.includes("/oauth2/v2.0/token")) {
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        const drive = channelDriveResponse(url);
        if (drive) return drive;
        return Response.json({
          attachments: [
            {
              contentType: "reference",
              name: "data.csv",
              contentUrl: "https://contoso.sharepoint.com/data.csv",
            },
          ],
        });
      }),
    );
    const result = await buildChannelFileContentParts(ref, creds);
    expect(result.notes).toEqual([]);
    expect(result.parts).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("cancels an oversized Graph metadata stream before attempting a download", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1));
      },
      cancel,
    });
    const request = mockHttps(() => incoming("unexpected"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/oauth2/v2.0/token")) {
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        return new Response(stream);
      }),
    );
    const result = await buildChannelFileContentParts(ref, creds);
    expect(result.parts).toEqual([]);
    expect(result.notes[0]).toContain("byte cap");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("aborts a stalled Graph metadata response within the download deadline", async () => {
    let signal: AbortSignal | null | undefined;
    const request = mockHttps(() => incoming("unexpected"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, options: RequestInit) => {
        if (url.includes("/oauth2/v2.0/token")) {
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        signal = options.signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              signal!.addEventListener(
                "abort",
                () => controller.error(signal!.reason),
                { once: true },
              );
            },
          }),
        );
      }),
    );
    const result = await buildChannelFileContentParts(ref, creds, {
      downloadTimeoutMs: 10,
    });
    expect(result.parts).toEqual([]);
    expect(result.notes[0]).toContain("timed out");
    expect(signal?.aborted).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it("reads a channel message's reference attachment and downloads the CSV", async () => {
    routeFetch({
      message: {
        attachments: [
          {
            contentType: "reference",
            contentUrl:
              "https://contoso.sharepoint.com/sites/team/Shared Documents/incidents.csv",
            name: "incidents.csv",
          },
        ],
      },
      download: { body: new TextEncoder().encode("severity,count\nSev1,4") },
    });

    const { parts, notes } = await buildChannelFileContentParts(ref, creds);

    expect(notes).toEqual([]);
    expect(parts).toHaveLength(1);
    const text = (parts[0] as { type: string; text: string }).text;
    expect(text).toContain('Attached file "incidents.csv" (text/csv)');
    expect(text).toContain("severity,count");
  });

  it("ignores non-file (mention/html) attachments", async () => {
    routeFetch({
      message: {
        attachments: [
          { contentType: "messageReference", content: "{}" },
          { contentType: "reference" }, // no contentUrl
        ],
      },
    });
    const { parts, notes } = await buildChannelFileContentParts(ref, creds);
    expect(parts).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("notes a download permission failure (so the caller can react)", async () => {
    routeFetch({
      message: {
        attachments: [
          {
            contentType: "reference",
            contentUrl: "https://contoso.sharepoint.com/sites/team/x.csv",
            name: "x.csv",
          },
        ],
      },
      download: { ok: false, status: 403 },
    });
    const { parts, notes } = await buildChannelFileContentParts(ref, creds);
    expect(parts).toEqual([]);
    expect(notes[0]).toContain("Files.Read.All");
  });

  it("notes when the channel-message read fails (e.g. RSC not granted)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/oauth2/v2.0/token")) {
          return Response.json({ access_token: "t", expires_in: 3600 });
        }
        return new Response("forbidden", { status: 403 });
      }),
    );
    const { parts, notes } = await buildChannelFileContentParts(ref, creds);
    expect(parts).toEqual([]);
    expect(notes[0]).toContain("ChannelMessage.Read.Group");
  });
});

describe("Graph token cache per tenant", () => {
  it("a token is requested and cached per tenant", async () => {
    vi.resetModules();
    const { buildChannelFileContentParts: freshBuilder } =
      await import("./graph-files.js");
    const tokenUrls: string[] = [];
    const messageAuth: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/oauth2/v2.0/token")) {
          tokenUrls.push(url);
          const tenant = url.includes("/tenant-a/") ? "a" : "b";
          return Response.json({
            access_token: `token-${tenant}`,
            expires_in: 3600,
          });
        }
        const headers = (init?.headers ?? {}) as Record<string, string>;
        messageAuth.push(headers.Authorization ?? "");
        return Response.json({ attachments: [] });
      }),
    );
    for (const tenantId of ["tenant-a", "tenant-b", "tenant-a"]) {
      await freshBuilder(ref, { ...creds, tenantId });
    }
    expect(tokenUrls).toHaveLength(2);
    expect(tokenUrls[0]).toContain("/tenant-a/oauth2/v2.0/token");
    expect(tokenUrls[1]).toContain("/tenant-b/oauth2/v2.0/token");
    expect(messageAuth[2]).toBe(messageAuth[0]);
    expect(messageAuth[1]).not.toBe(messageAuth[0]);
  });
});

function channelActivity(tenantId: string) {
  return {
    id: "100",
    type: "message",
    attachments: [],
    conversation: {
      id: "19:abc@thread.tacv2;messageid=100",
      conversationType: "channel",
      tenantId,
    },
    channelData: {
      team: { aadGroupId: "team-1" },
      teamsChannelId: "19:abc@thread.tacv2",
      tenant: { id: tenantId },
    },
  };
}

describe("Graph credentials per activity tenant", () => {
  function collect(tenantId: string) {
    const adapter = new TeamsAdapter({
      clientId: "app-1",
      clientSecret: "secret",
      tenantId: "home",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (adapter as any).collectInboundFileParts(
      channelActivity(tenantId),
    ) as Promise<{ parts: unknown[]; notes: string[] }>;
  }

  it("a channel file in tenant B requests a Graph token from tenant B", async () => {
    const tokenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/oauth2/v2.0/token")) {
          tokenUrls.push(url);
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        return Response.json({ attachments: [] });
      }),
    );
    await collect("tenant-b-unique");
    expect(tokenUrls).toHaveLength(1);
    expect(tokenUrls[0]).toContain("/tenant-b-unique/oauth2/v2.0/token");
  });

  it("a tenant without consent yields the existing couldn't-read note, not an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 401 })),
    );
    const { parts, notes } = await collect("tenant-noconsent");
    expect(parts).toEqual([]);
    expect(notes.join(" ")).toContain("couldn't get a Graph token");
  });

  it("single-tenant config behaves as today", async () => {
    const tokenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/oauth2/v2.0/token")) {
          tokenUrls.push(url);
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        return Response.json({ attachments: [] });
      }),
    );
    await collect("home");
    expect(tokenUrls[0]).toContain("/home/oauth2/v2.0/token");
  });
});

describe("channel files are limited to the channel's own drive", () => {
  const TEAM_DRIVE = "b!team-drive";
  function stubGraph(itemDriveId: string | undefined) {
    publicDns();
    const request = mockHttps(() => incoming("a,b\n1,2"));
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.includes("/oauth2/v2.0/token")) {
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        if (url.includes("/filesFolder")) {
          return Response.json({ parentReference: { driveId: TEAM_DRIVE } });
        }
        if (url.includes("/driveItem")) {
          return Response.json({
            id: "item-1",
            parentReference:
              itemDriveId === undefined ? {} : { driveId: itemDriveId },
          });
        }
        return Response.json({
          attachments: [
            {
              contentType: "reference",
              name: "salaries.csv",
              contentUrl:
                "https://contoso.sharepoint.com/sites/hr/salaries.csv",
            },
          ],
        });
      }),
    );
    return { request, urls };
  }

  it("skips a reference attachment stored outside the channel's drive without downloading it", async () => {
    const { request, urls } = stubGraph("b!other-drive");
    const { parts, notes } = await buildChannelFileContentParts(ref, creds);
    expect(parts).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('skipped "salaries.csv"');
    expect(notes[0]).toContain("channel");
    expect(request).not.toHaveBeenCalled();
    expect(
      urls.some((u) =>
        u.includes(
          `/teams/team-1/channels/${encodeURIComponent(ref.channelId)}/filesFolder`,
        ),
      ),
    ).toBe(true);
  });

  it("skips a reference attachment whose drive cannot be determined", async () => {
    const { request } = stubGraph(undefined);
    const { parts, notes } = await buildChannelFileContentParts(ref, creds);
    expect(parts).toEqual([]);
    expect(notes[0]).toContain('skipped "salaries.csv"');
    expect(request).not.toHaveBeenCalled();
  });

  it("downloads a reference attachment stored in the channel's drive", async () => {
    const { request } = stubGraph(TEAM_DRIVE);
    const { parts, notes } = await buildChannelFileContentParts(ref, creds);
    expect(notes).toEqual([]);
    expect(parts).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("skips every file when the channel's drive cannot be read", async () => {
    publicDns();
    const request = mockHttps(() => incoming("a,b\n1,2"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/oauth2/v2.0/token")) {
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        if (url.includes("/filesFolder")) {
          return new Response("forbidden", { status: 403 });
        }
        return Response.json({
          attachments: [
            {
              contentType: "reference",
              name: "x.csv",
              contentUrl: "https://contoso.sharepoint.com/sites/team/x.csv",
            },
          ],
        });
      }),
    );
    const { parts, notes } = await buildChannelFileContentParts(ref, creds);
    expect(parts).toEqual([]);
    expect(notes[0]).toContain("channel's files");
    expect(request).not.toHaveBeenCalled();
  });
});

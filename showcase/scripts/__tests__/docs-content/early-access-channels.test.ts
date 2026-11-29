// The docs' early-access channel pages (/imessage, /whatsapp, /sms, /rcs),
// one page each, at one URL. next.config's redirects list the channels by
// hand (they can't import app code), so the two lists must match and the
// channels' rules must run before any legacy `:framework` rule.
// `scripts/check-redirects.mjs` checks the same redirects on a running server.
import fs from "node:fs";
import path from "node:path";

import { describe, expect, test, vi } from "vitest";

// markdown.ts and live-scope.ts import through shell-docs' `@/` alias, which
// this package doesn't resolve: point those specifiers at the files, and
// stand in for the generated registry (shell-docs' src/data is gitignored).
vi.mock("@/data/docs-modes.json", () => ({
  default: { mastra: "generated", "langgraph-python": "generated" },
}));
vi.mock(
  "@/lib/early-access/channels",
  () => import("../../../shell-docs/src/lib/early-access/channels"),
);
vi.mock(
  "@/lib/frontends",
  () => import("../../../shell-docs/src/lib/frontends"),
);
vi.mock(
  "@/lib/base-path",
  () => import("../../../shell-docs/src/lib/base-path"),
);
vi.mock(
  "@/lib/live-scope",
  () => import("../../../shell-docs/src/lib/live-scope"),
);
vi.mock("@/proto/data", () => import("../../../shell-docs/src/proto/data"));

import {
  EARLY_ACCESS_CHANNEL_IDS as REDIRECTED_CHANNEL_IDS,
  nextConfigRedirects,
} from "../../../shell-docs/src/lib/redirects/next-config-redirects.mjs";
import {
  EARLY_ACCESS_CHANNEL_IDS,
  earlyAccessChannel,
} from "../../../shell-docs/src/lib/early-access/channels";
import { EARLY_ACCESS_CHANNEL_COPY } from "../../../shell-docs/src/lib/early-access/copy";
import {
  channelMarkdownResponse,
  channelPageMarkdown,
} from "../../../shell-docs/src/lib/early-access/markdown";
import {
  UNSCOPED_SEGMENTS,
  scopedHref,
} from "../../../shell-docs/src/lib/live-scope";

const SHELL_DOCS = path.resolve(import.meta.dirname, "../../../shell-docs");
const CHANNEL = `:channel(${EARLY_ACCESS_CHANNEL_IDS.join("|")})`;

describe("next.config redirects under the early-access channels", () => {
  test("list the same channels as the app", () => {
    expect([...REDIRECTED_CHANNEL_IDS]).toEqual([...EARLY_ACCESS_CHANNEL_IDS]);
  });

  test("send a path under a channel to its page, temporarily, before any other rule", () => {
    expect(nextConfigRedirects.slice(0, 3)).toEqual([
      {
        source: `/${CHANNEL}/:path+.md`,
        destination: "/:channel.md",
        permanent: false,
      },
      {
        source: `/${CHANNEL}/:path+.mdx`,
        destination: "/:channel.md",
        permanent: false,
      },
      {
        source: `/${CHANNEL}/:path+`,
        destination: "/:channel",
        permanent: false,
      },
    ]);
  });

  test("leave no leading-param rule ahead of them", () => {
    // `/:framework(...)/channels` caught `/whatsapp/channels` and sent it,
    // permanently, to `/slack/whatsapp`, a 404.
    const first = nextConfigRedirects.find((rule) =>
      rule.source.startsWith("/:"),
    );
    expect(first?.source.startsWith(`/${CHANNEL}/`)).toBe(true);
  });

  test("send WhatsApp's old platform page to its page, before the Slack catch-all", () => {
    const sources = nextConfigRedirects.map((rule) => rule.source);
    for (const suffix of [".md", ".mdx", ""]) {
      const own = sources.indexOf(`/channels/platforms/whatsapp${suffix}`);
      expect(own).toBeGreaterThan(-1);
      expect(nextConfigRedirects[own]).toMatchObject({
        destination: `/whatsapp${suffix}`,
        permanent: true,
      });
      expect(own).toBeLessThan(
        sources.indexOf(`/channels/platforms/:path*${suffix}`),
      );
    }
  });
});

describe("Markdown under an early-access channel", () => {
  test("a path under a channel redirects to the channel's Markdown", () => {
    for (const id of EARLY_ACCESS_CHANNEL_IDS) {
      for (const rest of [["quickstart"], ["channels"], ["a", "b"]]) {
        const response = channelMarkdownResponse([id, ...rest]);
        expect(response?.status).toBe(307);
        expect(response?.headers.get("location")).toBe(`/${id}.md`);
      }
    }
  });

  test("the channel's own path is its Markdown", async () => {
    const response = channelMarkdownResponse(["whatsapp"]);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8",
    );
    expect(await response?.text()).toBe(channelPageMarkdown("whatsapp"));
  });

  test("other paths are not a channel's", () => {
    expect(channelMarkdownResponse([])).toBeNull();
    expect(channelMarkdownResponse(["quickstart"])).toBeNull();
    expect(channelMarkdownResponse(["mastra", "whatsapp"])).toBeNull();
  });
});

describe("links to an early-access channel", () => {
  test("are never scoped under the reader's framework or frontend", () => {
    for (const id of EARLY_ACCESS_CHANNEL_IDS) {
      expect(UNSCOPED_SEGMENTS.has(id)).toBe(true);
      expect(
        scopedHref(`/${id}`, { frontend: "react", framework: "mastra" }),
      ).toBe(`/${id}`);
      expect(
        scopedHref(`/${id}`, { frontend: "vue", framework: "mastra" }),
      ).toBe(`/${id}`);
      expect(
        scopedHref(`/${id}#book`, { frontend: "slack", framework: null }),
      ).toBe(`/${id}#book`);
    }
  });

  test("leave docs links scoped as before", () => {
    expect(
      scopedHref("/quickstart", { frontend: "vue", framework: "mastra" }),
    ).toBe("/vue/mastra/quickstart");
    expect(
      scopedHref("/whatsapp-guide", { frontend: "react", framework: "mastra" }),
    ).toBe("/mastra/whatsapp-guide");
  });
});

describe("the frontend list every docs page loads", () => {
  const imports = (file: string) =>
    fs
      .readFileSync(path.join(SHELL_DOCS, file), "utf8")
      .match(/^\s*import\s[^;]*;/gm) ?? [];

  test("imports nothing, so the landing pages' copy stays out of the docs' bundle", () => {
    expect(imports("src/lib/frontends.ts")).toEqual([]);
  });

  test("is all the channels' booking details import", () => {
    for (const line of imports("src/lib/early-access/channels.ts")) {
      expect(line).toMatch(/from "\.\.\/frontends";$/);
    }
  });
});

describe("the channel pages' words", () => {
  test("each description fits the social card, which cuts at 132 characters", () => {
    for (const id of EARLY_ACCESS_CHANNEL_IDS) {
      expect(
        EARLY_ACCESS_CHANNEL_COPY[id].meta.description.length,
      ).toBeLessThanOrEqual(132);
    }
  });

  test("WhatsApp's Markdown links the adapter that ships today", () => {
    const note =
      "Prefer to hold the WhatsApp credentials yourself? The [WhatsApp adapter](/reference/channels/sdk/direct-adapters#whatsapp) is available today.";
    expect(channelPageMarkdown("whatsapp")).toContain(note);
    // The channels with no adapter yet don't link one.
    for (const id of ["imessage", "sms", "rcs"] as const) {
      expect(channelPageMarkdown(id)).not.toContain("direct-adapters");
    }
  });

  test("each page names the agent frameworks once each, with their docs", () => {
    for (const id of EARLY_ACCESS_CHANNEL_IDS) {
      const markdown = channelPageMarkdown(id);
      expect(markdown).toContain("## Backed by any agent");
      // A framework in several languages shows once, under its family's name.
      expect(markdown.split("[LangGraph](").length - 1).toBe(1);
      expect(markdown).toContain("[Mastra](/mastra)");
      // CopilotKit's own built-in agent isn't one a reader brings.
      expect(markdown).not.toContain("(/built-in-agent)");
    }
  });

  test("each page names AG-UI once, where it says any agent works, and never in its hero", () => {
    for (const id of EARLY_ACCESS_CHANNEL_IDS) {
      const copy = EARLY_ACCESS_CHANNEL_COPY[id];
      expect(copy.hero.title).not.toContain("AG-UI");
      expect(copy.hero.lede).not.toContain("AG-UI");
      expect(copy.meta.title).not.toContain("AG-UI");
      expect(copy.meta.description).not.toContain("AG-UI");
      const markdown = channelPageMarkdown(id);
      expect(markdown.split("AG-UI").length - 1).toBe(1);
      expect(markdown).toContain("over [AG-UI](/ag-ui),");
    }
  });

  test("each page lists what a person sees in the channel, in short lines", () => {
    for (const id of EARLY_ACCESS_CHANNEL_IDS) {
      const { items } = EARLY_ACCESS_CHANNEL_COPY[id].beyond;
      expect(items.length).toBeGreaterThanOrEqual(4);
      expect(items.length).toBeLessThanOrEqual(6);
      for (const item of items) {
        expect(item.body.length, item.title).toBeLessThanOrEqual(80);
        // Every channel but SMS, which is text only, shows each feature.
        expect(!!item.visual, item.title).toBe(id !== "sms");
      }
    }
  });

  test("Get early access leads to the channel's wait list, with the channel's ref", () => {
    for (const id of EARLY_ACCESS_CHANNEL_IDS) {
      const url = `https://dashboard.operations.copilotkit.ai/early-access/channels?platform=${id}&ref=docs_${id}_early_access`;
      expect(earlyAccessChannel(id)?.waitlistUrl).toBe(url);
      expect(channelPageMarkdown(id)).toContain(`[Get early access](${url})`);
    }
  });

  test("each list ends with everything else, as links only", () => {
    for (const id of EARLY_ACCESS_CHANNEL_IDS) {
      expect(channelPageMarkdown(id)).toContain(
        "And much more: every feature of [CopilotKit](/) and [CopilotKit Intelligence](/intelligence/overview).",
      );
    }
  });
});

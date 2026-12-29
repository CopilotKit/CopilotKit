// @vitest-environment jsdom
import { expect, it } from "vitest";

it("distinguishes unfinished activities from validated tool results", async () => {
  const {
    ɵMcpAppSnapshotSchema: snapshot,
    MCPAppsActivityContentSchema: complete,
  } = await import("../content-schema");
  const binding = { resourceUri: "ui://test/card", serverHash: "server" };
  for (const toolState of ["partial", "cancelled"]) {
    const input = { ...binding, toolState };
    expect(snapshot.parse(input)).toEqual(input);
    expect(complete.safeParse(input).success).toBe(false);
    expect(
      snapshot.safeParse({ ...input, result: { content: 42 } }).success,
    ).toBe(false);
  }
  for (const toolState of [undefined, "complete", ""]) {
    expect(snapshot.safeParse({ ...binding, toolState }).success).toBe(false);
  }
  expect(
    snapshot.parse({
      ...binding,
      result: { structuredContent: { answer: 42 } },
    }),
  ).toEqual({
    ...binding,
    result: { content: [], structuredContent: { answer: 42 } },
  });
  const text = { type: "text", text: "ok", extension: 1 };
  expect(
    complete.parse({ ...binding, result: { content: [text] } }).result.content,
  ).toEqual([text]);
  expect(() =>
    complete.parse({
      ...binding,
      result: { content: [{ type: "text", text: false }] },
    }),
  ).toThrow(/Invalid MCP content block/);
});

it("applies each sandbox source list only to its intended directive", async () => {
  const { buildSandboxHTML } = await import("../sandbox");
  const domains = [
    "localhost:4321",
    "wss://*.one.example:*/stream",
    "https://sub.domain.example:9443/app/v2",
    "example.com/",
  ];
  const html = buildSandboxHTML({
    connectDomains: [
      ...domains,
      "bad domain",
      "https://invalid:port",
      "!example.com",
      "example.com!",
      "'unsafe-eval'",
      "invalid; script-src *",
    ],
    frameDomains: ["https://frame.example"],
    baseUriDomains: ["https://base.example"],
  });
  expect(html).toContain(
    "connect-src " + domains.join(" ") + "; frame-src https://frame.example;",
  );
  expect(html).toContain("base-uri https://base.example;");
  expect(html).not.toContain("script-src *");
  expect(
    buildSandboxHTML({ connectDomains: [42] as unknown as string[] }),
  ).toContain("connect-src 'none';");
});

it("keeps the widget opaque for data URLs and clears stale srcdoc on a proxy change", async () => {
  const { ɵloadMcpSandbox: load, ɵmcpAppSandboxFlags: flags } =
    await import("../sandbox");
  const frame = document.createElement("iframe");
  expect(flags()).toBe("allow-scripts allow-forms");
  const legacy = load(frame, undefined, {
    useDataUrlProxy: false,
    allowSameOriginFallback: true,
  });
  expect(legacy).toBe("allow-scripts allow-same-origin allow-forms");
  expect(frame.getAttribute("sandbox")).toBe(legacy);
  expect(frame.srcdoc).toContain("sandbox-proxy-ready");
  const isolated = load(frame, undefined, {
    useDataUrlProxy: true,
    allowSameOriginFallback: true,
  });
  expect(isolated).toBe(flags());
  expect(frame.hasAttribute("srcdoc")).toBe(false);
  expect(frame.src).toMatch(/^data:text\/html;charset=utf-8,/);
  expect(frame.title).toBe("Interactive MCP application");
  expect(frame.getAttribute("data-testid")).toBe("mcp-app-iframe");
  expect(frame.getAttribute("sandbox")).toBe(
    "allow-scripts allow-same-origin allow-forms",
  );
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { logger } from "@copilotkit/shared";
import type { FrontendToolHandlerContext } from "../../types";
import { RunHandler } from "../run-handler";
import { CopilotKitCore } from "../core";

/**
 * Minimal WebMCP `document.modelContext` double. Mirrors the spec's
 * registration semantics: a duplicate name rejects, and aborting the
 * registration signal unregisters the tool.
 */
function createFakeModelContext() {
  const registered = new Map<string, { tool: any; signal: AbortSignal }>();
  const registerTool = vi.fn(
    async (tool: any, options: { signal: AbortSignal }) => {
      if (registered.has(tool.name)) {
        throw new DOMException(
          `A tool with name '${tool.name}' is already registered`,
          "InvalidStateError",
        );
      }
      registered.set(tool.name, { tool, signal: options.signal });
      options.signal.addEventListener("abort", () => {
        registered.delete(tool.name);
      });
    },
  );
  return { registered, registerTool };
}

function stubWebMCP() {
  const modelContext = createFakeModelContext();
  vi.stubGlobal("document", { modelContext });
  return modelContext;
}

function createRunHandler(): RunHandler {
  return new RunHandler({} as CopilotKitCore);
}

function createDefaultOnRunHandler(): RunHandler {
  const runHandler = createRunHandler();
  runHandler.setDefaultWebMCPTools(true);
  return runHandler;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("RunHandler WebMCP registration", () => {
  it("registers a webmcp-enabled tool on document.modelContext", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    runHandler.addTool({
      name: "sayHello",
      description: "Say hello",
      webmcp: true,
    });

    expect(modelContext.registerTool).toHaveBeenCalledTimes(1);
    const entry = modelContext.registered.get("sayHello");
    expect(entry).toBeDefined();
    expect(entry!.tool.name).toBe("sayHello");
    expect(entry!.tool.description).toBe("Say hello");
    expect(entry!.tool.inputSchema).toEqual({
      type: "object",
      properties: {},
    });
  });

  it("does not register display-only tools or tools with webmcp: false", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    runHandler.addTool({ name: "plainTool", description: "No handler" });
    runHandler.addTool({
      name: "optOutTool",
      description: "webmcp false",
      webmcp: false,
    });

    expect(modelContext.registerTool).not.toHaveBeenCalled();
    expect(modelContext.registered.size).toBe(0);
  });

  it("is a no-op without WebMCP support (SSR, React Native)", () => {
    const runHandler = createRunHandler();

    expect(() => {
      runHandler.addTool({
        name: "sayHello",
        description: "Say hello",
        webmcp: true,
      });
    }).not.toThrow();
  });

  it("passes webmcp annotations through to the registration", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    runHandler.addTool({
      name: "searchDocs",
      description: "Search the docs",
      webmcp: {
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
    });

    const entry = modelContext.registered.get("searchDocs");
    expect(entry!.tool.annotations).toEqual({
      readOnlyHint: true,
      untrustedContentHint: true,
    });
  });

  it("builds inputSchema from the tool parameters", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    runHandler.addTool({
      name: "createProject",
      description: "Create a project",
      parameters: z.object({
        name: z.string().describe("Project name"),
      }),
      webmcp: true,
    });

    const entry = modelContext.registered.get("createProject");
    expect(entry!.tool.inputSchema.type).toBe("object");
    expect(entry!.tool.inputSchema.properties.name.type).toBe("string");
  });

  it("unregisters the tool when removeTool aborts the registration signal", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    runHandler.addTool({
      name: "sayHello",
      description: "Say hello",
      webmcp: true,
    });
    expect(modelContext.registered.has("sayHello")).toBe(true);

    runHandler.removeTool("sayHello");

    expect(modelContext.registered.has("sayHello")).toBe(false);
  });

  it("treats a re-registered tool object as a new definition", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    runHandler.addTool({
      name: "sayHello",
      description: "Say hello",
      webmcp: true,
    });
    runHandler.removeTool("sayHello");
    runHandler.addTool({
      name: "sayHello",
      description: "Say hello, updated",
      webmcp: { annotations: { readOnlyHint: true } },
    });

    const entry = modelContext.registered.get("sayHello");
    expect(entry!.tool.description).toBe("Say hello, updated");
    expect(entry!.tool.annotations).toEqual({ readOnlyHint: true });
  });

  it("applies the same availability rules as the agent tool list", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    runHandler.addTool({
      name: "hiddenTool",
      description: "available false",
      available: false,
      webmcp: true,
    });
    runHandler.addTool({
      name: "disabledTool",
      description: "available disabled",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      available: "disabled" as any,
      webmcp: true,
    });
    runHandler.addTool({
      name: "inspectorDisabled",
      description: "disabled via setToolEnabled",
      webmcp: true,
    });
    runHandler.setToolEnabled("inspectorDisabled", false);
    runHandler.addTool({
      name: "*",
      description: "wildcard",
      webmcp: true,
    });

    // The only registration (inspectorDisabled, before it was disabled) is
    // gone again; everything else was filtered out before registering.
    expect(modelContext.registered.size).toBe(0);

    runHandler.setToolEnabled("inspectorDisabled", true);

    expect(modelContext.registered.has("inspectorDisabled")).toBe(true);
  });

  it("keeps the first registration when two agent-scoped tools share a name", () => {
    const modelContext = stubWebMCP();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const runHandler = createRunHandler();

    runHandler.addTool({
      name: "dup",
      description: "global",
      webmcp: true,
    });
    runHandler.addTool({
      name: "dup",
      description: "scoped",
      agentId: "a",
      webmcp: true,
    });

    expect(modelContext.registered.size).toBe(1);
    expect(modelContext.registered.get("dup")!.tool.description).toBe("global");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("share the name 'dup'"),
    );
  });

  it("skips tools without a description (WebMCP rejects empty descriptions)", () => {
    const modelContext = stubWebMCP();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const runHandler = createRunHandler();

    runHandler.addTool({ name: "noDescription", webmcp: true });

    expect(modelContext.registerTool).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("requires a description"),
    );
  });

  it("warns instead of throwing when registerTool rejects", async () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();
    runHandler.addTool({
      name: "sayHello",
      description: "Say hello",
      webmcp: true,
    });
    expect(modelContext.registered.has("sayHello")).toBe(true);

    // A second handler registers the same name against the same page context;
    // the duplicate-name rejection is warned, not thrown.
    const second = createRunHandler();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    second.addTool({
      name: "sayHello",
      description: "Say hello again",
      webmcp: true,
    });

    await vi.waitFor(() => {
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "WebMCP registration failed for tool 'sayHello'",
        ),
      );
    });
    expect(second.tools.map((t) => t.name)).toContain("sayHello");
  });

  it("keeps the replacement when a stale registration rejects late", async () => {
    const registered = new Map<string, { tool: any; signal: AbortSignal }>();
    let rejectFirst!: (error: unknown) => void;
    const registerTool = vi.fn(
      async (tool: any, options: { signal: AbortSignal }) => {
        if (registered.has(tool.name)) {
          throw new DOMException("duplicate", "InvalidStateError");
        }
        registered.set(tool.name, { tool, signal: options.signal });
        options.signal.addEventListener("abort", () => {
          registered.delete(tool.name);
        });
        if (tool.description === "first") {
          // Defer this registration's outcome; the test rejects it after a
          // replacement has already been registered.
          await new Promise((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
      },
    );
    vi.stubGlobal("document", { modelContext: { registerTool } });
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const runHandler = createRunHandler();
    runHandler.addTool({
      name: "sayHello",
      description: "first",
      webmcp: true,
    });

    // Replace the tool object: the stale registration is aborted and a new
    // one takes over while the first is still pending.
    runHandler.removeTool("sayHello");
    runHandler.addTool({
      name: "sayHello",
      description: "second",
      webmcp: true,
    });
    await vi.waitFor(() => {
      expect(registerTool).toHaveBeenCalledTimes(2);
    });
    expect(registered.get("sayHello")!.tool.description).toBe("second");

    // The stale registration rejects after the replacement is registered.
    // The guard must ignore it silently: the rejection belongs to a
    // registration that was deliberately replaced.
    rejectFirst(new Error("late failure"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Scoped to the WebMCP channel: these fixtures declare no `parameters`, so
    // the registry also warns about the missing schema (PE-109). The guard's
    // only observable here is the registration-failure warning.
    expect(
      warnSpy.mock.calls.filter((call) =>
        String(call[0]).includes("WebMCP registration failed"),
      ),
    ).toEqual([]);

    // The replacement's bookkeeping survived: removeTool aborts the live
    // registration's own signal, so the browser entry goes away.
    runHandler.removeTool("sayHello");
    expect(registered.has("sayHello")).toBe(false);
  });

  it("executes the tool handler when a browser agent calls the tool", async () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();
    const handler = vi.fn(
      async (args: { name: string }, _context: FrontendToolHandlerContext) => ({
        greeting: `Hello ${args.name}`,
      }),
    );

    runHandler.addTool({
      name: "sayHello",
      description: "Say hello",
      parameters: z.object({ name: z.string() }),
      handler,
      webmcp: true,
    });

    const entry = modelContext.registered.get("sayHello");
    const result = await entry!.tool.execute(
      { name: "Ada" },
      { signal: new AbortController().signal },
    );

    expect(result).toEqual({ greeting: "Hello Ada" });
    expect(handler).toHaveBeenCalledWith(
      { name: "Ada" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const [handlerArgs, context] = handler.mock.calls[0]!;
    expect(context.agent).toBeUndefined();
    expect(context.toolCall.function.name).toBe("sayHello");
    expect(JSON.parse(context.toolCall.function.arguments)).toEqual(
      handlerArgs,
    );
  });

  it("returns an empty string for a display-only tool without a handler", async () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    runHandler.addTool({
      name: "showCard",
      description: "Show a card",
      webmcp: true,
    });

    const entry = modelContext.registered.get("showCard");
    const result = await entry!.tool.execute({}, {});
    expect(result).toBe("");
  });

  it("re-registers provider tools after a setTools re-sync", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();

    const original = {
      name: "providerTool",
      description: "from props",
      webmcp: true,
    };
    runHandler.initialize([original]);
    expect(modelContext.registered.get("providerTool")!.tool.description).toBe(
      "from props",
    );

    // The provider re-derives its tool list and re-syncs with a fresh object.
    runHandler.setTools([{ ...original, description: "from props, updated" }]);

    expect(modelContext.registered.get("providerTool")!.tool.description).toBe(
      "from props, updated",
    );
  });

  it("exposes the shadowed tool again when the shadowing registration is removed", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();
    runHandler.addTool({
      name: "sayHello",
      description: "first",
      webmcp: true,
    });
    const unregister = runHandler.addTool({
      name: "sayHello",
      description: "second",
      webmcp: true,
    });
    expect(modelContext.registered.get("sayHello")!.tool.description).toBe(
      "second",
    );

    unregister();

    expect(modelContext.registered.get("sayHello")!.tool.description).toBe(
      "first",
    );
  });

  it("unregisters every tool on dispose and registers none afterwards", () => {
    const modelContext = stubWebMCP();
    const runHandler = createRunHandler();
    runHandler.initialize([
      { name: "providerTool", description: "from props", webmcp: true },
    ]);
    runHandler.addTool({ name: "hookTool", description: "h", webmcp: true });
    const signals = [...modelContext.registered.values()].map(
      (entry) => entry.signal,
    );

    runHandler.dispose([]);
    runHandler.addTool({ name: "lateTool", description: "l", webmcp: true });

    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(modelContext.registered.size).toBe(0);
  });
});

const handler = async () => "ok";

describe("RunHandler WebMCP default (defaultWebMCPTools)", () => {
  it("registers a tool with a handler and description when webmcp is unset", () => {
    const modelContext = stubWebMCP();
    const runHandler = createDefaultOnRunHandler();

    runHandler.addTool({
      name: "searchOrders",
      description: "Search",
      handler,
    });

    expect(modelContext.registered.has("searchOrders")).toBe(true);
  });

  it("registers provider tools passed to initialize", () => {
    const modelContext = stubWebMCP();
    const runHandler = createDefaultOnRunHandler();

    runHandler.initialize(
      [{ name: "providerTool", description: "from props", handler }],
      { defaultWebMCPTools: true },
    );

    expect(modelContext.registered.has("providerTool")).toBe(true);
  });

  it("leaves out tools a browser agent cannot call on its own", () => {
    const modelContext = stubWebMCP();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const runHandler = createDefaultOnRunHandler();

    runHandler.addTool({ name: "displayOnly", description: "No handler" });
    runHandler.addTool({ name: "noDescription", handler });
    runHandler.addTool({
      name: "approval",
      description: "Ask the user",
      type: "human-in-the-loop",
      handler,
    });
    runHandler.addTool({
      name: "optedOut",
      description: "Opted out",
      handler,
      webmcp: false,
    });

    expect(modelContext.registerTool).not.toHaveBeenCalled();
    // Tools that never asked for WebMCP are skipped silently.
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("WebMCP"));
  });

  it("registers only explicit tools when defaultWebMCPTools is false", () => {
    const modelContext = stubWebMCP();
    const runHandler = createDefaultOnRunHandler();
    runHandler.initialize(
      [{ name: "providerTool", description: "from props", handler }],
      { defaultWebMCPTools: false },
    );

    runHandler.addTool({ name: "hookTool", description: "Hook", handler });
    runHandler.addTool({
      name: "explicitTool",
      description: "Opted in",
      handler,
      webmcp: true,
    });

    expect([...modelContext.registered.keys()]).toEqual(["explicitTool"]);
  });

  it("adds and removes default registrations when the setting changes", () => {
    const modelContext = stubWebMCP();
    const runHandler = createDefaultOnRunHandler();

    runHandler.addTool({
      name: "defaultTool",
      description: "Default",
      handler,
    });
    runHandler.addTool({
      name: "explicitTool",
      description: "Opted in",
      handler,
      webmcp: true,
    });
    expect(modelContext.registered.size).toBe(2);

    runHandler.setDefaultWebMCPTools(false);
    expect([...modelContext.registered.keys()]).toEqual(["explicitTool"]);

    runHandler.setDefaultWebMCPTools(true);
    expect(modelContext.registered.has("defaultTool")).toBe(true);
    expect(modelContext.registered.size).toBe(2);
    // The explicit tool stayed registered through both changes.
    const explicitCalls = modelContext.registerTool.mock.calls.filter(
      ([tool]) => tool.name === "explicitTool",
    );
    expect(explicitCalls).toHaveLength(1);
  });

  it("prefers a tool that set webmcp itself over a default-only tool with the same name", () => {
    const modelContext = stubWebMCP();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const runHandler = createDefaultOnRunHandler();

    runHandler.addTool({
      name: "search",
      description: "a",
      agentId: "a",
      handler,
    });
    runHandler.addTool({
      name: "search",
      description: "b",
      agentId: "b",
      handler,
      webmcp: { annotations: { readOnlyHint: true } },
    });

    expect(modelContext.registered.get("search")?.tool.description).toBe("b");
    expect(
      modelContext.registered.get("search")?.tool.annotations,
    ).toMatchObject({ readOnlyHint: true });
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("share the name"),
    );
  });

  it("does not warn when same-named agent-scoped tools only use the default", () => {
    const modelContext = stubWebMCP();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const runHandler = createDefaultOnRunHandler();

    runHandler.addTool({
      name: "dup",
      description: "a",
      agentId: "a",
      handler,
    });
    runHandler.addTool({
      name: "dup",
      description: "b",
      agentId: "b",
      handler,
    });

    expect(modelContext.registered.size).toBe(1);
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("share the name"),
    );
  });
});

describe("CopilotKitCore startWebMCP / stopWebMCP", () => {
  it("registers nothing until startWebMCP when deferWebMCP is set", () => {
    const modelContext = stubWebMCP();
    const core = new CopilotKitCore({
      tools: [{ name: "providerTool", description: "from config", handler }],
      defaultWebMCPTools: true,
      deferWebMCP: true,
    });
    core.addTool({ name: "hookTool", description: "Hook", handler });
    expect(modelContext.registerTool).not.toHaveBeenCalled();

    core.startWebMCP();
    core.startWebMCP();

    expect([...modelContext.registered.keys()].sort()).toEqual([
      "hookTool",
      "providerTool",
    ]);
    expect(modelContext.registerTool).toHaveBeenCalledTimes(2);
  });

  it("releases every registration on stopWebMCP and restores them on startWebMCP", () => {
    const modelContext = stubWebMCP();
    const core = new CopilotKitCore({
      tools: [{ name: "providerTool", description: "from config", handler }],
      defaultWebMCPTools: true,
    });
    expect(modelContext.registered.has("providerTool")).toBe(true);

    core.stopWebMCP();
    core.addTool({ name: "hookTool", description: "Hook", handler });
    core.setDefaultWebMCPTools(false);
    core.setDefaultWebMCPTools(true);
    expect(modelContext.registered.size).toBe(0);

    core.startWebMCP();
    expect([...modelContext.registered.keys()].sort()).toEqual([
      "hookTool",
      "providerTool",
    ]);
  });
});

describe("CopilotKitCore defaultWebMCPTools", () => {
  const tool = { name: "searchOrders", description: "Search", handler };

  it("is off by default", () => {
    const modelContext = stubWebMCP();
    const core = new CopilotKitCore({
      tools: [tool, { ...tool, name: "explicitTool", webmcp: true }],
    });

    expect(core.defaultWebMCPTools).toBe(false);
    expect([...modelContext.registered.keys()]).toEqual(["explicitTool"]);
  });

  it("follows the config and the setter", () => {
    const modelContext = stubWebMCP();
    const core = new CopilotKitCore({
      tools: [tool],
      defaultWebMCPTools: false,
    });

    expect(core.defaultWebMCPTools).toBe(false);
    expect(modelContext.registered.size).toBe(0);

    core.setDefaultWebMCPTools(true);
    expect(modelContext.registered.has("searchOrders")).toBe(true);
  });
});

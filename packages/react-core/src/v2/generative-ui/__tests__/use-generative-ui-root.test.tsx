import React, { StrictMode, useEffect, useLayoutEffect, useState } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { RunAgentInput } from "@ag-ui/client";
import {
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
  buildGenerativeUIMarkdownGuidelines,
  buildGenerativeUIPrompt,
  envelopeToManifest,
  GENERATIVE_UI_ACTIVITY_TYPE,
  GENERATIVE_UI_AGENT_FUNCTION_CALLS,
  GENERATIVE_UI_FUNCTION_CALL_ACTIVITY_TYPE,
  randomUUID,
  readCopilotKitUIEnvelope,
} from "@copilotkit/shared";
import type { GenerativeUISurfaceContent } from "@copilotkit/shared";
import { CopilotKitProvider } from "../../providers/CopilotKitProvider";
import { useCopilotKit } from "../../context";
import { useFrontendTool } from "../../hooks/use-frontend-tool";
import {
  MockStepwiseAgent,
  activitySnapshotEvent,
  runFinishedEvent,
  runStartedEvent,
  toolCallChunkEvent,
} from "../../__tests__/utils/test-helpers";
import { createGenerativeUI } from "../catalog";
import { createGenerativeUIDispatcher } from "@copilotkit/core/generative-ui";
import { GenerativeUISurfaceManager } from "@copilotkit/core/generative-ui";
import { buildGenerativeUIManifest } from "@copilotkit/core/generative-ui";
import { useGenerativeUIFunction } from "../hooks";
import { useGenerativeUIRuntime } from "../runtime-context";
import type {
  GenerativeUIConfig,
  GenerativeUIRuntime,
} from "../runtime-context";

class CapturingAgent extends MockStepwiseAgent {
  static inputs: RunAgentInput[] = [];
  run(input: RunAgentInput) {
    CapturingAgent.inputs.push(input);
    return super.run(input);
  }
}

const ui = createGenerativeUI({
  id: "shop",
  functions: {
    applyCoupon: { parameters: z.object({ code: z.string() }) },
  },
  components: {
    Box: { component: () => null },
    Button: {
      component: () => null,
      props: z.object({ label: z.string() }),
    },
  },
});

/** The guideline for this UI: no events, no multiple slot, and no function mounted. */
const SMALL_GUIDELINE = buildGenerativeUIMarkdownGuidelines({
  components: ["Box", "Button"],
  functions: false,
  events: false,
  templates: false,
  checks: false,
});

type CouponHandler = (args: { code: string }) => unknown;
type CopilotKit = ReturnType<typeof useCopilotKit>["copilotkit"];

function Coupon({ handler }: { handler: CouponHandler }) {
  useGenerativeUIFunction(ui, "applyCoupon", handler);
  return null;
}

function setup(config: GenerativeUIConfig = { ui }) {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent();
  const other = new CapturingAgent();
  const captured: {
    runtime?: GenerativeUIRuntime | null;
    copilotkit?: CopilotKit;
  } = {};
  function Probe() {
    captured.runtime = useGenerativeUIRuntime();
    captured.copilotkit = useCopilotKit().copilotkit;
    return null;
  }
  // StrictMode mounts, unmounts and mounts the handler hook's effect again.
  let current = config;
  const tree = (handler?: CouponHandler) => (
    <CopilotKitProvider
      agents__unsafe_dev_only={{ default: agent, other }}
      generativeUI={current}
    >
      <Probe />
      {handler && (
        <StrictMode>
          <Coupon handler={handler} />
        </StrictMode>
      )}
    </CopilotKitProvider>
  );
  const { rerender, unmount } = render(tree());
  return {
    agent,
    other,
    runtime: captured.runtime!,
    copilotkit: captured.copilotkit!,
    setHandler: (handler?: CouponHandler) => rerender(tree(handler)),
    /** Renders with a new config. Returns the runtime of that config. */
    setConfig: (next: GenerativeUIConfig) => {
      current = next;
      rerender(tree());
      return captured.runtime!;
    },
    unmount,
  };
}

/** Runs `agent` once to the end. Returns the input of that run. */
async function runOnce(copilotkit: CopilotKit, agent: CapturingAgent) {
  const index = CapturingAgent.inputs.length;
  const pending = copilotkit.runAgent({ agent });
  await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(index + 1));
  agent.emit(runStartedEvent());
  agent.emit(runFinishedEvent());
  await pending;
  return CapturingAgent.inputs[index];
}

/** The envelope of a run, read the way the runtime reads it. */
function envelopeOf(input: RunAgentInput) {
  return readCopilotKitUIEnvelope(input.forwardedProps);
}

/** The one inline catalog of the envelope of a run. */
function catalogOf(input: RunAgentInput) {
  return envelopeOf(input)?.["1.0"].inlineCatalogs?.[0];
}

function buttonSurface(surfaceId: string): GenerativeUISurfaceContent {
  return {
    surfaceId,
    target: "chat",
    catalogId: "shop",
    status: "ready",
    rejected: [],
    operations: [
      { version: "1.0", createSurface: { surfaceId, catalogId: "shop" } },
      {
        version: "1.0",
        updateComponents: {
          surfaceId,
          components: [{ id: "root", component: "Button", label: "Buy now" }],
        },
      },
    ],
  };
}

/** A surface whose root is a component that the catalog does not have. */
function missingRootSurface(surfaceId: string): GenerativeUISurfaceContent {
  return {
    ...buttonSurface(surfaceId),
    operations: [
      { version: "1.0", createSurface: { surfaceId, catalogId: "shop" } },
      {
        version: "1.0",
        updateComponents: {
          surfaceId,
          components: [{ id: "root", component: "Missing" }],
        },
      },
    ],
  };
}

/** The development warnings about a skipped, malformed activity message. */
function malformedWarnings(warn: ReturnType<typeof vi.spyOn>) {
  return warn.mock.calls
    .map((call) => String(call[0]))
    .filter((message) => message.includes("malformed"));
}

const origin = { surfaceId: "s1", componentId: "root" };

afterEach(() => vi.restoreAllMocks());

describe("useGenerativeUIRoot", () => {
  it("exposes a declared function only while a handler is mounted", async () => {
    const { runtime, setHandler } = setup();
    const invoke = () =>
      runtime.dispatcher.invoke("applyCoupon", { code: "SAVE" }, origin);
    expect(runtime.dispatcher.listExposed()).toEqual({});
    const before = await invoke();
    expect(!before.ok && before.error.code).toBe("function_not_found");

    setHandler(() => "applied");
    expect(Object.keys(runtime.dispatcher.listExposed())).toEqual([
      "applyCoupon",
    ]);
    await expect(invoke()).resolves.toEqual({ ok: true, result: "applied" });

    setHandler(undefined);
    expect(runtime.dispatcher.listExposed()).toEqual({});
    const after = await invoke();
    expect(!after.ok && after.error.code).toBe("function_not_found");
  });

  it("runs the latest handler closure and keeps one registration across re-renders and StrictMode remounts", async () => {
    const { runtime, setHandler } = setup();
    const first = vi.fn(() => "first");
    const latest = vi.fn(() => "latest");
    setHandler(first);
    setHandler(latest);

    const result = await runtime.dispatcher.invoke(
      "applyCoupon",
      { code: "SAVE" },
      origin,
    );

    // Two registrations would give `function_conflict`.
    expect(result).toEqual({ ok: true, result: "latest" });
    expect(latest).toHaveBeenCalledExactlyOnceWith({ code: "SAVE" });
    expect(first).not.toHaveBeenCalled();
  });

  it("reportError never throws when the host onError throws", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onError = vi.fn((_info: unknown) => {
      throw new Error("host boom");
    });
    const { runtime } = setup({ ui, errorBoundary: { onError } });

    expect(() =>
      runtime.reportError({
        kind: "render",
        surfaceId: "s1",
        error: new Error("render failed"),
      }),
    ).not.toThrow();

    // A rejected operation reports from inside ingestion, which must survive too.
    expect(() =>
      runtime.manager.ingest("t1", "default", missingRootSurface("s1")),
    ).not.toThrow();

    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[1][0]).toMatchObject({
      kind: "operation",
      surfaceId: "s1",
    });
    expect(consoleError).toHaveBeenCalledWith(
      "[generativeUI] errorBoundary.onError threw:",
      expect.objectContaining({ message: "host boom" }),
    );
  });

  describe("envelope", () => {
    it("sends the tool envelope in the 1.0 capabilities shape, with the components and no instructions", async () => {
      const { copilotkit, agent } = setup();

      const envelope = envelopeOf(await runOnce(copilotkit, agent));

      expect(envelope).toStrictEqual({
        "1.0": {
          supportedCatalogIds: ["shop"],
          inlineCatalogs: [
            {
              catalogId: "shop",
              protocolVersion: "1.0",
              components: {
                Box: expect.any(Object),
                Button: expect.any(Object),
              },
              functions: expect.objectContaining({
                formatCurrency: expect.any(Object),
              }),
            },
          ],
        },
        metadata: {
          extensions: {
            copilotkit_format: 3,
            copilotkit_transport: "tool",
            copilotkit_targets: [{ id: "chat", kind: "chat" }],
            copilotkit_surfaces: {},
            copilotkit_contextSent: false,
          },
        },
      });
    });

    it("sends an envelope that the runtime turns back into the manifest of the client", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { copilotkit, agent, runtime, setHandler } = setup();
      setHandler(() => "applied");
      act(() =>
        runtime.manager.ingest(
          agent.threadId,
          "default",
          missingRootSurface("s1"),
        ),
      );

      const envelope = envelopeOf(await runOnce(copilotkit, agent));

      expect(envelope && envelopeToManifest(envelope)).toEqual({
        catalogId: "shop",
        catalogIds: ["shop"],
        components: {
          Box: expect.any(Object),
          Button: {
            props: expect.objectContaining({
              properties: {
                label: expect.objectContaining({ type: "string" }),
              },
            }),
          },
        },
        functions: expect.objectContaining({
          applyCoupon: {
            parameters: expect.objectContaining({
              properties: { code: expect.objectContaining({ type: "string" }) },
            }),
            allowedCallers: "rendererOnly",
          },
          formatCurrency: expect.any(Object),
        }),
        targets: [{ id: "chat", kind: "chat" }],
        surfaces: {
          s1: {
            target: "chat",
            rejected: [
              'operation 1: component "root": unknown component "Missing"',
            ],
          },
        },
        transport: "tool",
        contextSent: false,
        instructions: undefined,
        hasComponents: true,
      });
    });

    it("sends the markdown envelope with the guideline, and with the components by default", async () => {
      const { copilotkit, agent } = setup({ ui, transport: "markdown" });

      const input = await runOnce(copilotkit, agent);

      expect(envelopeOf(input)?.metadata.extensions).toMatchObject({
        copilotkit_transport: "markdown",
        copilotkit_contextSent: true,
      });
      expect(catalogOf(input)?.instructions).toBe(SMALL_GUIDELINE);
      expect(Object.keys(catalogOf(input)?.components ?? {})).toEqual([
        "Box",
        "Button",
      ]);
    });

    it("leaves out the components and marks the context as not sent when the markdown options turn them off", async () => {
      const { copilotkit, agent } = setup({
        ui,
        transport: "markdown",
        includeCatalog: false,
        sendContext: false,
      });

      const input = await runOnce(copilotkit, agent);

      expect(catalogOf(input)).toStrictEqual({
        catalogId: "shop",
        protocolVersion: "1.0",
        functions: expect.objectContaining({
          formatCurrency: expect.any(Object),
        }),
        instructions: SMALL_GUIDELINE,
      });
      expect(
        envelopeOf(input)?.metadata.extensions.copilotkit_contextSent,
      ).toBe(false);
    });

    it("adds the function rules to the markdown guideline only while a function is mounted", async () => {
      const { copilotkit, agent, setHandler } = setup({
        ui,
        transport: "markdown",
      });

      const before = await runOnce(copilotkit, agent);
      setHandler(() => "ok");
      const after = await runOnce(copilotkit, agent);

      expect(catalogOf(before)?.instructions).not.toContain(
        "callRendererFunction",
      );
      // While the agent path is off, mounting a function adds no rule.
      if (GENERATIVE_UI_AGENT_FUNCTION_CALLS) {
        expect(catalogOf(after)?.instructions).toContain(
          "callRendererFunction",
        );
      } else {
        expect(catalogOf(after)?.instructions).not.toContain(
          "callRendererFunction",
        );
      }
    });

    it("sends the envelope only to the agents in agentIds", async () => {
      const { copilotkit, agent, other } = setup({
        ui,
        agentIds: ["default"],
      });

      const listed = await runOnce(copilotkit, agent);
      const unlisted = await runOnce(copilotkit, other);

      expect(catalogOf(listed)?.catalogId).toBe("shop");
      expect(unlisted.forwardedProps).not.toHaveProperty("copilotkit");
    });

    it("removes the envelope on unmount", async () => {
      const { copilotkit, agent, unmount } = setup();
      await runOnce(copilotkit, agent);
      expect(copilotkit.getPropertiesForAgent("default")).toHaveProperty(
        "copilotkit",
      );

      unmount();

      expect(copilotkit.getPropertiesForAgent("default")).toEqual({});
    });

    it("keeps the envelope on a tool follow-up run after the provider re-renders with new properties", async () => {
      CapturingAgent.inputs = [];
      const agent = new CapturingAgent();
      let copilotkit!: CopilotKit;

      function SwitchUserTool({ onSwitch }: { onSwitch: () => void }) {
        copilotkit = useCopilotKit().copilotkit;
        useFrontendTool({
          name: "switchUser",
          parameters: z.object({}),
          followUp: true,
          // Commit the host re-render (and the provider's properties effect)
          // before core starts the follow-up run.
          handler: async () => {
            await act(async () => onSwitch());
          },
        });
        return null;
      }
      function Host() {
        const [userId, setUserId] = useState("a");
        return (
          // Inline objects on purpose: every re-render hands the provider a new `properties`.
          <CopilotKitProvider
            agents__unsafe_dev_only={{ default: agent }}
            properties={{ userId }}
            generativeUI={{ ui }}
          >
            <SwitchUserTool onSwitch={() => setUserId("b")} />
          </CopilotKitProvider>
        );
      }
      render(<Host />);

      void copilotkit.runAgent({ agent });
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      expect(catalogOf(CapturingAgent.inputs[0])?.catalogId).toBe("shop");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId: "tc1",
          toolCallName: "switchUser",
          parentMessageId: "m1",
          delta: "{}",
        }),
      );
      agent.emit(runFinishedEvent());
      agent.complete();

      // Follow-up runs do not fire onAgentRunStarted. The envelope is a
      // scoped entry, so new provider properties do not replace it.
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(2));
      const followUp = CapturingAgent.inputs[1];
      expect(followUp.forwardedProps.userId).toBe("b");
      expect(catalogOf(followUp)?.catalogId).toBe("shop");
    });
  });

  describe("debug source", () => {
    it("gives core a snapshot of the catalog, functions, and surfaces, and removes it on unmount", () => {
      const { copilotkit, runtime, setHandler, unmount } = setup();
      const source = copilotkit.ɵgenerativeUIDebugSource;
      expect(source).toBeDefined();

      setHandler(() => "applied");
      runtime.manager.ingest("t1", "default", buttonSurface("s1"));
      runtime.manager.setActiveThread("t1");
      const snapshot = source!.getSnapshot();
      expect(snapshot.catalogId).toBe("shop");
      expect(snapshot.transport).toBe("tool");
      expect(Object.keys(snapshot.components)).toEqual(["Box", "Button"]);
      expect(snapshot.functions.applyCoupon?.handlers).toBe(1);
      expect(snapshot.targets).toEqual([{ id: "chat", kind: "chat" }]);
      expect(snapshot.lastRun).toBeUndefined();
      expect(snapshot.surfaces).toHaveLength(1);
      expect(snapshot.surfaces[0]).toMatchObject({
        surfaceId: "s1",
        threadId: "t1",
        target: "chat",
        status: "ready",
        rejected: [],
      });
      expect(snapshot.surfaces[0]?.operations).toHaveLength(2);

      unmount();
      expect(copilotkit.ɵgenerativeUIDebugSource).toBeUndefined();
    });

    it("keeps the envelope of the last run and the render_ui guide that the runtime builds from it", async () => {
      const { copilotkit, agent } = setup();
      const listener = vi.fn();
      copilotkit.ɵgenerativeUIDebugSource!.subscribe(listener);

      const input = await runOnce(copilotkit, agent);

      const lastRun =
        copilotkit.ɵgenerativeUIDebugSource!.getSnapshot().lastRun;
      const sent = envelopeOf(input)!;
      expect(listener).toHaveBeenCalled();
      expect(lastRun?.agentId).toBe(agent.agentId);
      expect(lastRun?.envelope).toEqual(sent);
      expect(lastRun?.prompt).toEqual([
        {
          title: "render_ui guide",
          source: "runtime",
          text: buildGenerativeUIPrompt(envelopeToManifest(sent)),
        },
      ]);
    });

    it("shows the context entries that a markdown run sends", async () => {
      // The test setup gives every randomUUID call one id, so the second
      // context entry would replace the first.
      let count = 0;
      vi.mocked(randomUUID).mockImplementation(() => `id-${count++}`);
      onTestFinished(() => {
        vi.mocked(randomUUID).mockImplementation(() => "mock-thread-id");
      });
      const { copilotkit, agent } = setup({ ui, transport: "markdown" });

      const input = await runOnce(copilotkit, agent);

      const contextValue = (description: string) =>
        input.context.find((entry) => entry.description === description)?.value;
      const lastRun =
        copilotkit.ɵgenerativeUIDebugSource!.getSnapshot().lastRun;
      expect(
        lastRun?.prompt.map(({ source, text }) => ({ source, text })),
      ).toEqual([
        {
          source: "context",
          text: contextValue(GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION),
        },
        {
          source: "context",
          text: contextValue(GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION),
        },
      ]);
    });
  });

  describe("manifest functions", () => {
    it("does not advertise a built-in under a name the app declared, even while no handler is mounted", () => {
      const { runtime } = setup();
      const manifest = buildGenerativeUIManifest(runtime, undefined);
      // The test UI declares addToCart; formatNumber is a built-in.
      expect(manifest.functions).toHaveProperty("formatNumber");
      const shadowing = createGenerativeUI({
        id: "shadow",
        functions: {
          formatNumber: { parameters: z.object({ value: z.number() }) },
        },
        components: {},
      });
      const manager = new GenerativeUISurfaceManager(shadowing);
      const dispatcher = createGenerativeUIDispatcher({
        getDeclared: () => shadowing.functions,
      });
      const shadowed = buildGenerativeUIManifest(
        { ui: shadowing, manager, dispatcher },
        undefined,
      );
      expect(shadowed.functions).not.toHaveProperty("formatNumber");
      expect(shadowed.functions).toHaveProperty("formatCurrency");
    });

    it("advertises the built-ins with their return type and as UI-only, and openUrl as a gesture function", () => {
      const { runtime } = setup();
      const { functions } = buildGenerativeUIManifest(runtime, undefined);
      expect(functions.formatNumber).toMatchObject({
        returnType: "string",
        allowedCallers: "rendererOnly",
      });
      expect(functions.formatNumber).not.toHaveProperty(
        "requiresUserActivation",
      );
      expect(functions.openUrl).toMatchObject({
        returnType: "void",
        allowedCallers: "rendererOnly",
        requiresUserActivation: true,
      });
      expect(functions.series.returnType).toBe("array");
    });
  });

  describe("forwardEvent", () => {
    it("adds the event as a user message with the label of its component, then runs the agent", async () => {
      const { runtime, agent } = setup();
      act(() =>
        runtime.manager.ingest(agent.threadId, "default", buttonSurface("s1")),
      );

      const pending = runtime.forwardEvent(
        { name: "buy", ...origin, context: { sku: "a" } },
        "default",
      );
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      agent.emit(runStartedEvent());
      agent.emit(runFinishedEvent());

      await expect(pending).resolves.toEqual({ ok: true, result: undefined });
      expect(CapturingAgent.inputs[0].messages.at(-1)).toMatchObject({
        role: "user",
        content: "Buy now\n\nsku: a",
      });
    });

    it("sends the A2UI action message of the event in the envelope of its run, and not in the next run", async () => {
      const { runtime, agent, other, copilotkit } = setup();
      act(() =>
        runtime.manager.ingest(agent.threadId, "default", buttonSurface("s1")),
      );

      const pending = runtime.forwardEvent(
        {
          name: "buy",
          ...origin,
          timestamp: "2026-10-20T10:00:00.000Z",
          userMessage: "Buy it",
          context: { sku: "a" },
        },
        "default",
      );
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      const sent = envelopeOf(CapturingAgent.inputs[0]);
      expect(sent?.metadata.extensions.copilotkit_action).toEqual({
        version: "1.0",
        action: {
          name: "buy",
          surfaceId: "s1",
          sourceComponentId: origin.componentId,
          timestamp: "2026-10-20T10:00:00.000Z",
          userMessage: "Buy it",
          context: { sku: "a" },
        },
      });
      agent.emit(runStartedEvent());
      // Another agent that runs in the meantime gets the envelope, but not
      // a click meant for this one.
      const elsewhere = readCopilotKitUIEnvelope(
        copilotkit.getPropertiesForAgent("other"),
      );
      expect(elsewhere?.["1.0"].supportedCatalogIds).toEqual(["shop"]);
      expect(elsewhere?.metadata.extensions).not.toHaveProperty(
        "copilotkit_action",
      );
      agent.emit(runFinishedEvent());
      await expect(pending).resolves.toEqual({ ok: true, result: undefined });

      // Once the run is over, a request that reads the properties with no
      // run start (a suggestion request, a follow-up) gets no action.
      await waitFor(() =>
        expect(
          readCopilotKitUIEnvelope(copilotkit.getPropertiesForAgent("default"))
            ?.metadata.extensions,
        ).not.toHaveProperty("copilotkit_action"),
      );

      // A run that the user starts carries no action.
      const plain = envelopeOf(await runOnce(copilotkit, agent));
      expect(plain?.metadata.extensions).not.toHaveProperty(
        "copilotkit_action",
      );
    });

    it("sends the action of an event for another agent while this one runs", async () => {
      const { runtime, agent, other, copilotkit } = setup();
      // The first agent runs; its run start set the shared envelope.
      const first = copilotkit.runAgent({ agent });
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      agent.emit(runStartedEvent());

      // A click for the other agent: its run gets no run-start notification
      // while the first one runs, and still carries its action.
      const pending = runtime.forwardEvent(
        { name: "pick", ...origin, context: { plan: "team" } },
        "other",
      );
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(2));
      const action = envelopeOf(CapturingAgent.inputs[1])?.metadata.extensions
        .copilotkit_action;
      expect(action?.action).toMatchObject({
        name: "pick",
        context: { plan: "team" },
      });
      // The first agent did not get it.
      expect(
        readCopilotKitUIEnvelope(copilotkit.getPropertiesForAgent("default"))
          ?.metadata.extensions,
      ).not.toHaveProperty("copilotkit_action");

      other.emit(runStartedEvent());
      other.emit(runFinishedEvent());
      // The action goes when the run ends, before any follow-up run; the
      // agent was not watched before, so the agent itself says so.
      await waitFor(() =>
        expect(
          readCopilotKitUIEnvelope(copilotkit.getPropertiesForAgent("other"))
            ?.metadata.extensions,
        ).not.toHaveProperty("copilotkit_action"),
      );
      await expect(pending).resolves.toEqual({ ok: true, result: undefined });
      agent.emit(runFinishedEvent());
      await first;
    });

    it("drops an event while the agent runs or another event is on its way, and takes the next one once idle", async () => {
      const { runtime, agent } = setup();
      act(() =>
        runtime.manager.ingest(agent.threadId, "default", buttonSurface("s1")),
      );
      const event = { name: "buy", ...origin, context: { sku: "a" } };

      // A double click: the second event arrives before the run has started.
      const first = runtime.forwardEvent(event, "default");
      const repeat = await runtime.forwardEvent(event, "default");
      expect(!repeat.ok && repeat.error.code).toBe("agent_busy");
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      agent.emit(runStartedEvent());

      // A click while the reply streams.
      const midRun = await runtime.forwardEvent(event, "default");
      expect(!midRun.ok && midRun.error.code).toBe("agent_busy");
      agent.emit(runFinishedEvent());
      await expect(first).resolves.toEqual({ ok: true, result: undefined });
      expect(CapturingAgent.inputs).toHaveLength(1);

      // Idle again: the next event is sent.
      const next = runtime.forwardEvent(event, "default");
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(2));
      agent.emit(runStartedEvent());
      agent.emit(runFinishedEvent());
      await expect(next).resolves.toEqual({ ok: true, result: undefined });
    });

    it("reports event_forward_failed when the agent does not exist", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const onError = vi.fn();
      const { runtime } = setup({ ui, errorBoundary: { onError } });

      const result = await runtime.forwardEvent(
        { name: "buy", ...origin, context: {} },
        "missing",
      );

      expect(!result.ok && result.error.code).toBe("event_forward_failed");
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "event", surfaceId: "s1" }),
      );
      expect(CapturingAgent.inputs).toHaveLength(0);
    });
  });

  describe("ingesting the activity messages of an agent", () => {
    const activity = (id: string, content: unknown) => ({
      id,
      role: "activity" as const,
      activityType: GENERATIVE_UI_ACTIVITY_TYPE,
      content,
    });
    it.each([
      ["null", null],
      ["a string", "text"],
      ["no operations", { ...buttonSurface("bad"), operations: undefined }],
      [
        "a rejected entry with a NaN index",
        {
          ...buttonSurface("bad"),
          rejected: [{ index: Number.NaN, reason: "x" }],
        },
      ],
    ])(
      "skips content that is %s with a development warning, and still ingests the valid content after it",
      async (_label, content) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const { runtime, agent, copilotkit } = setup();
        const messages = [
          activity("bad", content),
          activity("good", buttonSurface("s1")),
        ] as unknown as typeof agent.messages;
        // Ingested at the run start, then on each change of the messages.
        agent.setMessages(messages);
        await runOnce(copilotkit, agent);
        // Core and the agent log a throwing subscriber with console.error.
        expect(error).not.toHaveBeenCalled();
        expect(runtime.manager.getSurface(agent.threadId, "s1")).toBeDefined();
        expect(malformedWarnings(warn)).toHaveLength(1);
        // The same messages again: no new warning for the same issue.
        expect(() => act(() => agent.setMessages([...messages]))).not.toThrow();
        expect(error).not.toHaveBeenCalled();
        expect(malformedWarnings(warn)).toHaveLength(1);
      },
    );

    it("does not warn in production", async () => {
      vi.stubEnv("NODE_ENV", "production");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { runtime, agent, copilotkit } = setup();
      agent.setMessages([
        activity("bad", null),
        activity("good", buttonSurface("s1")),
      ] as unknown as typeof agent.messages);
      await runOnce(copilotkit, agent);
      expect(runtime.manager.getSurface(agent.threadId, "s1")).toBeDefined();
      expect(malformedWarnings(warn)).toHaveLength(0);
    });
  });

  describe("runs that the app starts with agent.runAgent()", () => {
    const messages = [
      {
        id: "a1",
        role: "activity" as const,
        activityType: GENERATIVE_UI_ACTIVITY_TYPE,
        content: buttonSurface("s1"),
      },
    ];

    it("reads the messages of the run", async () => {
      const { runtime, agent } = setup();
      const pending = agent.runAgent();
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      agent.emit(runStartedEvent());
      agent.setMessages(messages);
      agent.emit(runFinishedEvent());
      await pending;
      expect(runtime.manager.getSurface(agent.threadId, "s1")).toBeDefined();
    });

    const surfaceEvent = (surfaceId = "s1") =>
      activitySnapshotEvent({
        messageId: `activity-${surfaceId}`,
        activityType: GENERATIVE_UI_ACTIVITY_TYPE,
        content: { ...buttonSurface(surfaceId) },
      });

    it.each([
      ["an effect", useEffect],
      ["a layout effect", useLayoutEffect],
    ])(
      "reads a run that a child starts in %s when it mounts",
      async (_label, useMountEffect) => {
        CapturingAgent.inputs = [];
        const agent = new CapturingAgent();
        const handler = vi.fn<CouponHandler>(() => "ok");
        let runtime: GenerativeUIRuntime | null = null;
        let pending: Promise<unknown> | undefined;
        function Starter() {
          runtime = useGenerativeUIRuntime();
          useMountEffect(() => {
            pending = agent.runAgent();
          }, []);
          return null;
        }
        render(
          <CopilotKitProvider
            agents__unsafe_dev_only={{ default: agent }}
            generativeUI={{ ui }}
          >
            <Coupon handler={handler} />
            <Starter />
          </CopilotKitProvider>,
        );
        await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
        agent.emit(runStartedEvent());
        agent.emit(surfaceEvent());
        agent.emit(
          activitySnapshotEvent({
            messageId: "activity-call",
            activityType: GENERATIVE_UI_FUNCTION_CALL_ACTIVITY_TYPE,
            content: {
              functionCallId: "call-1",
              callFunction: { "@call": "applyCoupon", args: { code: "SAVE" } },
            },
          }),
        );
        // The surface streams before this first run ends.
        await waitFor(() =>
          expect(runtime?.manager.getSurfaceForTarget("chat")?.surfaceId).toBe(
            "s1",
          ),
        );
        agent.emit(runFinishedEvent());
        await pending;
        // The call gets its answer from this run. While agent calls are off,
        // the answer is an error, and the handler does not run.
        await waitFor(() =>
          expect(
            agent.messages.filter(({ role }) => role === "developer"),
          ).toEqual([
            expect.objectContaining({
              content: expect.stringContaining('"functionCallId":"call-1"'),
            }),
          ]),
        );
        expect(handler.mock.calls).toEqual(
          GENERATIVE_UI_AGENT_FUNCTION_CALLS ? [[{ code: "SAVE" }]] : [],
        );
      },
    );

    it("makes the thread of the run active, so a named target shows its surface", async () => {
      const { runtime, agent } = setup();
      const pending = agent.runAgent();
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      agent.emit(runStartedEvent());
      agent.emit(surfaceEvent());
      await waitFor(() =>
        expect(runtime.manager.getSurfaceForTarget("chat")?.surfaceId).toBe(
          "s1",
        ),
      );
      expect(runtime.manager.getActiveThread()).toBe(agent.threadId);
      agent.emit(runFinishedEvent());
      await pending;
    });

    it("streams a run that is under way into the new manager when the ui changes", async () => {
      const { runtime, agent, setConfig } = setup();
      const pending = agent.runAgent();
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      agent.emit(runStartedEvent());
      // A new `ui` object makes a new manager. The run keeps the subscribers
      // that it started with, so the events must come from the agent.
      const next = setConfig({ ui: { ...ui } });
      expect(next.manager).not.toBe(runtime.manager);
      agent.emit(surfaceEvent());
      await waitFor(() =>
        expect(next.manager.getSurfaceForTarget("chat")).toBeDefined(),
      );
      expect(runtime.manager.getSurface(agent.threadId, "s1")).toBeUndefined();
      agent.emit(runFinishedEvent());
      await pending;
    });

    it("ignores a run of an agent that left the registry, until the agent is back", async () => {
      const { runtime, agent, other, copilotkit } = setup();
      const pending = agent.runAgent();
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      agent.emit(runStartedEvent());
      act(() => copilotkit.setAgents__unsafe_dev_only({ other }));
      agent.emit(surfaceEvent("s1"));
      await waitFor(() => expect(agent.messages).toHaveLength(1));
      expect(runtime.manager.getSurface(agent.threadId, "s1")).toBeUndefined();

      act(() =>
        copilotkit.setAgents__unsafe_dev_only({ default: agent, other }),
      );
      agent.emit(surfaceEvent("s2"));
      await waitFor(() =>
        expect(runtime.manager.getSurface(agent.threadId, "s2")).toBeDefined(),
      );
      agent.emit(runFinishedEvent());
      await pending;
    });

    it("does not read the runs of a clone of the agent", async () => {
      const { runtime, agent } = setup();
      const clone = agent.clone();
      // AbstractAgent.clone() copies the subscribers. The mock does not.
      clone.subscribers = [...agent.subscribers];
      clone.threadId = "suggestion-thread";
      const pending = clone.runAgent();
      await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
      clone.emit(runStartedEvent());
      clone.setMessages(messages);
      clone.emit(runFinishedEvent());
      await pending;
      expect(runtime.manager.getSurface(agent.threadId, "s1")).toBeUndefined();
      expect(
        runtime.manager.getSurface("suggestion-thread", "s1"),
      ).toBeUndefined();
    });

    it("does not read the messages of an agent before its first run", async () => {
      const { runtime, agent } = setup();
      const onMessagesChanged = vi.fn();
      agent.subscribe({ onMessagesChanged });
      agent.setMessages(messages);
      await waitFor(() => expect(onMessagesChanged).toHaveBeenCalled());
      expect(runtime.manager.getSurface(agent.threadId, "s1")).toBeUndefined();
    });
  });
});

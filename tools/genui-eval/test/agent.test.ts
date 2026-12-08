import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunAgentInput } from "@ag-ui/client";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { BuiltInAgent } from "@copilotkit/runtime/v2";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadCasesFile } from "../src/cases";
import { catalogSource, loadCatalog } from "../src/catalog";
import { agentModel } from "../src/cli";
import { defineEvalConfig, resolvePlan } from "../src/config";
import { runSample } from "../src/harness";
import { failures } from "../src/report";
import { readRun } from "../src/results";
import { runEval } from "../src/run";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/catalogs/${name}`, import.meta.url));
const CASES_FILE = fixture("demo.cases.jsonl");
const catalog = loadCatalog(catalogSource(fixture("demo.json")));
const cases = Object.fromEntries(
  loadCasesFile(CASES_FILE).map((c) => [c.id, c]),
);

const fence = (...ops: unknown[]) =>
  `\`\`\`a2ui\n${ops.map((op) => JSON.stringify(op)).join("\n")}\n\`\`\``;

/** What the agent behind the endpoint answers, by case id. */
const REPLIES: Record<string, string> = {
  "demo-revenue-kpi": `Revenue grew 12.5% in November.\n\n${fence({
    version: "1.0",
    createSurface: {
      surfaceId: "revenue",
      dataModel: { revenue: 42000 },
      components: [
        { id: "root", component: "Column", children: ["kpi"] },
        {
          id: "kpi",
          component: "KpiCard",
          label: "Revenue in November",
          value: { "@path": "/revenue" },
          hint: "USD, +12.5% on October",
        },
      ],
    },
  })}`,
  // A component the demo catalog does not have: a failure to inspect.
  "demo-quarter-kpis": `Here is Q3.\n\n${fence({
    version: "1.0",
    createSurface: {
      surfaceId: "q3",
      components: [
        { id: "root", component: "Card", children: ["kpi"] },
        { id: "kpi", component: "KpiCard", label: "Revenue", value: 128400 },
      ],
    },
  })}`,
  "demo-month-filter": `Pick a month, then refresh.\n\n${fence({
    version: "1.0",
    createSurface: {
      surfaceId: "filter",
      dataModel: { month: "November" },
      components: [
        { id: "root", component: "Row", children: ["month", "refresh"] },
        {
          id: "month",
          component: "TextField",
          label: "Month",
          value: { "@path": "/month" },
        },
        {
          id: "refresh",
          component: "Button",
          label: "Refresh",
          onPress: { event: { name: "refresh" } },
        },
      ],
    },
  })}`,
  "demo-define-churn":
    "Churn is the share of customers who stop paying in a period.",
};

/** A model that streams a fixed text reply. */
function scriptedModel(text: string) {
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream<LanguageModelV3StreamPart>({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: text },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 100,
                noCache: 100,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 50, text: 50, reasoning: undefined },
            },
          },
        ],
      }),
    }),
  });
}

/**
 * A plain AG-UI agent over HTTP: it takes RunAgentInput as JSON and streams
 * the events of a built-in agent back as SSE. The harness's `eval-<case>`
 * thread id picks the reply.
 */
let server: Server;
let url: string;
const received: RunAgentInput[] = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const input = JSON.parse(Buffer.concat(chunks).toString()) as RunAgentInput;
    received.push(input);
    const reply = REPLIES[input.threadId.replace(/^eval-/, "")] ?? "Hello.";
    const agent = new BuiltInAgent({
      model: scriptedModel(reply),
      maxSteps: 1,
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    agent.run(input).subscribe({
      next: (event) => res.write(`data: ${JSON.stringify(event)}\n\n`),
      error: () => res.end(),
      complete: () => res.end(),
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  url = `http://localhost:${(server.address() as AddressInfo).port}/agent`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const root = `${mkdtempSync(join(tmpdir(), "genui-eval-agent-"))}/`;
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config = defineEvalConfig({
  models: [{ id: "fake", model: "fake:offline" }],
  presets: {
    offline: {
      models: ["fake"],
      cases: "all",
      samples: 1,
      judge: "fake:judge",
      reflection: "fake:reflect",
    },
  },
  transports: ["markdown"],
  budgetUsd: 1,
  judge: { model: "fake:judge" },
  reflection: { model: "fake:reflect" },
});

describe("agentModel", () => {
  it("makes a bare URL an AG-UI agent and keeps an explicit kind", () => {
    expect(agentModel("http://localhost:8000/agent")).toBe(
      "agui:http://localhost:8000/agent",
    );
    expect(
      agentModel("runtime:http://x/api/copilotkit/agent/default/run"),
    ).toBe("runtime:http://x/api/copilotkit/agent/default/run");
    expect(() => agentModel("localhost:8000")).toThrow("--agent must be");
  });
});

describe("runSample with an agent endpoint", () => {
  it("sends the client's envelope with the given catalog and reads the surfaces back", async () => {
    received.length = 0;
    const out = await runSample({
      case: cases["demo-revenue-kpi"],
      transport: "markdown",
      entry: { model: `agui:${url}`, headers: { "x-eval": "1" } },
      catalog,
    });
    expect(out.error).toBeUndefined();
    expect(out.parseErrors).toEqual([]);
    expect(out.surfaces).toHaveLength(1);
    expect(JSON.stringify(out.surfaces[0].operations)).toContain("KpiCard");
    // The endpoint ran its own model: nothing to record here.
    expect(out.systemPrompt).toBe("");

    const [input] = received;
    const envelope = (input.forwardedProps as any).copilotkit.ui["1.0"];
    expect(envelope.inlineCatalogs[0].catalogId).toBe("demo/cards@1");
    expect(Object.keys(envelope.inlineCatalogs[0].components)).toContain(
      "KpiCard",
    );
    const schema = input.context.find((entry) =>
      entry.description.includes("component schema"),
    );
    expect(schema?.value).toContain("KpiCard");
    expect(schema?.value).not.toContain("EntityCard");
    // The case's app context reaches the agent.
    expect(input.context.some((e) => e.value.includes("42000"))).toBe(true);
  });

  it("runs the middleware here for agui: and leaves it to the runtime for runtime:", async () => {
    received.length = 0;
    const c = cases["demo-revenue-kpi"];
    await runSample({
      case: c,
      transport: "tool",
      entry: { model: `agui:${url}` },
      catalog,
    });
    await runSample({
      case: c,
      transport: "tool",
      entry: { model: `runtime:${url}` },
      catalog,
    });
    const toolNames = received.map((input) => input.tools.map((t) => t.name));
    expect(toolNames[0]).toContain("render_ui");
    expect(toolNames[1]).not.toContain("render_ui");
  });
});

describe("runEval with an agent endpoint and a catalog", () => {
  it("scores the cases of the catalog and keeps a failure to inspect", async () => {
    const plan = resolvePlan(config, "offline", {
      models: [agentModel(url)],
    });
    const run = await runEval({
      config,
      plan,
      split: "train",
      budgetUsd: 1,
      root,
      catalog,
      casesFile: CASES_FILE,
      cases: Object.values(cases).map((c) => ({ case: c, split: "train" })),
    });
    const { run: stored, samples } = readRun(run.id, root);
    expect(stored.catalog).toBe("demo/cards@1");
    expect(stored.catalogFile).toBe(fixture("demo.json"));
    expect(stored.casesFile).toBe(CASES_FILE);
    expect(samples).toHaveLength(4);

    const byCase = Object.fromEntries(samples.map((s) => [s.case, s]));
    const kpi = byCase["demo-revenue-kpi"];
    expect(kpi.tiers.validity.pass).toBe(true);
    expect(kpi.tiers.fidelity.pass).toBe(true);
    expect(kpi.components).toEqual(["Column", "KpiCard"]);
    expect(kpi.costUsd).toBe(0);
    expect(byCase["demo-month-filter"].tiers.fidelity.pass).toBe(true);
    expect(byCase["demo-define-churn"].tiers.judgement.reasons).toEqual([]);

    const [failure] = failures(samples, { case: "demo-quarter-kpis" });
    expect(failure.model).toBe(`agui:${url}`);
    expect(failure.failed.validity).toContain(
      "surface did not render (no root)",
    );
    expect(
      failure.failed.fidelity?.some((r) =>
        r.includes('unknown component "Card"'),
      ),
    ).toBe(true);
  });

  it("refuses standard cases with another catalog", async () => {
    const plan = resolvePlan(config, "offline", { models: [agentModel(url)] });
    await expect(
      runEval({
        config,
        plan,
        split: "train",
        budgetUsd: 1,
        root,
        catalog,
        cases: [
          {
            split: "train",
            case: { ...cases["demo-revenue-kpi"], catalog: "standard" },
          },
        ],
      }),
    ).rejects.toThrow(
      '1 case(s) are for the standard catalog, not "demo/cards@1"',
    );
  });
});

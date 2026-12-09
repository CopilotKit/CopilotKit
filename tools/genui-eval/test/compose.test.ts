import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadCasesFile } from "../src/cases";
import { catalogSource, loadCatalog } from "../src/catalog";
import { agentModel } from "../src/cli";
import { callCompose, composeArgs, composeHeaders } from "../src/compose";
import type { ComposeArgs } from "../src/compose";
import { defineEvalConfig, resolvePlan } from "../src/config";
import { runSample } from "../src/harness";
import { failures } from "../src/report";
import { readRun } from "../src/results";
import { COMPOSE_NO_UI, estimateRun, planTasks, runEval } from "../src/run";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/catalogs/${name}`, import.meta.url));
const CASES_FILE = fixture("demo.cases.jsonl");
const catalog = loadCatalog(catalogSource(fixture("demo.json")));
const manifest =
  catalog.source.kind === "manifest"
    ? catalog.source.manifest
    : (undefined as never);
const cases = Object.fromEntries(
  loadCasesFile(CASES_FILE).map((c) => [c.id, c]),
);
const KEY = "cmp_test";

/** What the Compose server answers, by intent: operations, or a tool error. */
const ANSWERS: Record<string, unknown[] | string> = {
  [cases["demo-revenue-kpi"].message]: [
    {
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
          },
        ],
      },
    },
  ],
  [cases["demo-month-filter"].message]: [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "filter",
        components: [
          { id: "root", component: "Row", children: ["month", "go"] },
          {
            id: "month",
            component: "TextField",
            label: "Month",
            value: "November",
          },
          {
            id: "go",
            component: "Button",
            label: "Refresh",
            onPress: { event: { name: "refresh" } },
          },
        ],
      },
    },
  ],
  [cases["demo-quarter-kpis"].message]:
    'compose failed: attempt 1: operation 0: unknown component "Card"',
};

/** The `compose` tool the server lists. Its JSON is 78 characters long. */
const COMPOSE_TOOL = {
  name: "compose",
  description: "Renders UI.",
  inputSchema: { type: "object" },
};

/**
 * A Compose MCP server over Streamable HTTP, enough for the eval's client:
 * a session, the initialized notification, `tools/list` (except under
 * `/no-list/`, which answers it with "method not found"), and `compose`
 * answered over SSE. It takes only `Authorization: Bearer cmp_test`.
 */
let server: Server;
let url: string;
let origin: string;
const calls: Array<{ arguments: ComposeArgs; headers: IncomingHttpHeaders }> =
  [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401, { "content-type": "text/plain" }).end("401\n");
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (message.method === "initialize") {
      res
        .writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "s1",
        })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: message.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "compose-test", version: "0" },
            },
          }),
        );
      return;
    }
    if (message.method === "tools/list") {
      const listed = req.url?.startsWith("/no-list/")
        ? { error: { code: -32601, message: "Method not found" } }
        : {
            result: {
              tools: [
                { name: "other", inputSchema: { type: "object" } },
                COMPOSE_TOOL,
              ],
            },
          };
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...listed }));
      return;
    }
    calls.push({ arguments: message.params.arguments, headers: req.headers });
    const answer = ANSWERS[message.params.arguments.intent];
    const result =
      typeof answer === "string" || answer === undefined
        ? {
            isError: true,
            content: [{ type: "text", text: answer ?? "unknown intent" }],
          }
        : {
            content: [{ type: "text", text: "{}" }],
            structuredContent: {
              surfaceId: "s",
              catalogId: "demo/cards@1",
              operations: answer,
            },
          };
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
      );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  url = `${origin}/mcp`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const root = `${mkdtempSync(join(tmpdir(), "genui-eval-compose-"))}/`;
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

describe("compose arguments", () => {
  it("sends the request as the intent, the context as the data and the catalog inline", () => {
    const args = composeArgs(cases["demo-revenue-kpi"], manifest);
    expect(args.intent).toBe("How did revenue do in November?");
    expect(args.data).toMatchObject({ revenue: 42000 });
    expect(args.catalog.manifest.catalogId).toBe("demo/cards@1");
    expect(
      composeArgs(cases["demo-define-churn"], args.catalog.manifest),
    ).not.toHaveProperty("data");
  });

  it("sends COMPOSE_API_KEY unless the entry has its own authorization header", () => {
    const env = { COMPOSE_API_KEY: "cmp_env" };
    expect(composeHeaders(undefined, env)).toEqual({
      authorization: "Bearer cmp_env",
    });
    expect(composeHeaders({ Authorization: "Bearer x" }, env)).toEqual({
      Authorization: "Bearer x",
    });
    expect(composeHeaders(undefined, {})).toEqual({});
  });
});

describe("callCompose", () => {
  const call = (caseId: string, at = url) =>
    callCompose(at, composeArgs(cases[caseId], manifest), {
      authorization: `Bearer ${KEY}`,
    });

  it("times the tool call and sizes the listed compose tool", async () => {
    const result = await call("demo-revenue-kpi");
    expect(result).toHaveProperty("operations");
    expect(result.ms).toBeGreaterThanOrEqual(0);
    expect(result.toolChars).toBe(78);
  });

  it("keeps the timing and tool size on a compose tool error", async () => {
    const result = await call("demo-quarter-kpis");
    expect(result).toHaveProperty("error");
    expect(result.ms).toBeGreaterThanOrEqual(0);
    expect(result.toolChars).toBe(78);
  });

  it("still calls compose when the server does not support tools/list", async () => {
    const result = await call("demo-revenue-kpi", `${origin}/no-list/mcp`);
    expect(result).toHaveProperty("operations");
    expect(result.ms).toBeGreaterThanOrEqual(0);
    expect(result.toolChars).toBeUndefined();
  });
});

describe("runSample with a Compose server", () => {
  it("renders the operations of compose through the client's markdown path", async () => {
    calls.length = 0;
    const out = await runSample({
      case: cases["demo-revenue-kpi"],
      transport: "markdown",
      entry: {
        model: `compose:${url}`,
        headers: { authorization: `Bearer ${KEY}` },
      },
      catalog,
    });
    expect(out.error).toBeUndefined();
    expect(out.parseErrors).toEqual([]);
    expect(out.surfaces).toHaveLength(1);
    expect(out.visibleText).toBe("[surface revenue]");
    expect(calls[0].arguments.catalog.manifest.components).toHaveProperty(
      "KpiCard",
    );
  });

  it("gives the tool error as the run error", async () => {
    const out = await runSample({
      case: cases["demo-quarter-kpis"],
      transport: "markdown",
      entry: {
        model: `compose:${url}`,
        headers: { authorization: `Bearer ${KEY}` },
      },
      catalog,
    });
    expect(out.surfaces).toEqual([]);
    expect(out.error).toContain(
      'compose tool error: compose failed: attempt 1: operation 0: unknown component "Card"',
    );
  });
});

describe("runEval with a Compose server", () => {
  const plan = (headers?: Record<string, string>) => {
    const p = resolvePlan(config, "offline", {
      models: [agentModel(`compose:${url}`)],
    });
    p.models = p.models.map((m) => ({
      ...m,
      id: "compose",
      ...(headers ? { headers } : {}),
    }));
    return p;
  };
  const allCases = () =>
    Object.values(cases).map((c) => ({ case: c, split: "train" as const }));

  it("runs the UI cases once each, skips the prose case, and keeps the tool error to inspect", async () => {
    const run = await runEval({
      config,
      plan: plan({ authorization: `Bearer ${KEY}` }),
      split: "train",
      budgetUsd: 1,
      root,
      catalog,
      casesFile: CASES_FILE,
      cases: allCases(),
    });
    expect(run.stopped).toBeUndefined();
    const { run: stored, samples } = readRun(run.id, root);
    expect(stored.skipped).toEqual([
      { case: "demo-define-churn", model: "compose", reason: COMPOSE_NO_UI },
    ]);
    expect(samples.map((s) => s.case).sort()).toEqual([
      "demo-month-filter",
      "demo-quarter-kpis",
      "demo-revenue-kpi",
    ]);
    const byCase = Object.fromEntries(samples.map((s) => [s.case, s]));
    expect(byCase["demo-revenue-kpi"].tiers.validity.pass).toBe(true);
    expect(byCase["demo-revenue-kpi"].tiers.fidelity.pass).toBe(true);
    expect(byCase["demo-month-filter"].components).toEqual([
      "Row",
      "TextField",
      "Button",
    ]);
    const [failure] = failures(samples, { case: "demo-quarter-kpis" });
    expect(
      failure.failed.validity?.some((r) =>
        r.includes('unknown component "Card"'),
      ),
    ).toBe(true);
  });

  it("stops the run when the server refuses the key", async () => {
    const run = await runEval({
      config,
      plan: plan({ authorization: "Bearer cmp_wrong" }),
      split: "train",
      budgetUsd: 1,
      root,
      catalog,
      cases: allCases(),
    });
    expect(run.stopped).toBe("unauthorized");
    expect(readRun(run.id, root).samples).toEqual([]);
  });

  it("runs a Compose server once per case even with both transports", () => {
    const { tasks } = planTasks(allCases(), {
      ...plan(),
      transports: ["markdown", "tool"],
    });
    expect(tasks.map((t) => t.transport)).toEqual([
      "markdown",
      "markdown",
      "markdown",
    ]);
    expect(() =>
      planTasks(allCases(), { ...plan(), transports: ["tool"] }),
    ).toThrow("the transports must include markdown");
  });

  it("estimates only the samples it plans", () => {
    const priced = {
      ...config,
      prices: { "fake:judge": { input: 1, output: 1 } },
    };
    const both = {
      ...plan(),
      transports: ["markdown", "tool"] as Array<"markdown" | "tool">,
    };
    const { tasks } = planTasks(allCases(), both);
    const perSample = estimateRun({
      config: priced,
      plan: both,
      catalog,
      caseCount: 1,
      tasks: tasks.slice(0, 1),
    });
    expect(perSample).toBeGreaterThan(0);
    expect(
      estimateRun({
        config: priced,
        plan: both,
        catalog,
        caseCount: allCases().length,
        tasks,
      }),
    ).toBeCloseTo(3 * perSample, 10);
  });
});

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { main, scopeByIntegrationAndFeature } from "./frontend-matrix-ci.js";

vi.mock("playwright", () => ({
  chromium: {
    launch: () => {
      throw new Error("Unexpected browser launch");
    },
  },
}));

describe("frontend matrix CI command", () => {
  it("describes every route served by the shared integration origin", async () => {
    const source = await readFile(
      new URL("./frontend-matrix-ci.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain(
      "branch-local origin that serves /demos/*, /angular/*, and /vue/*",
    );
  });

  it("scopes baseline cells and accepted failures to one proof job", () => {
    const cells = [
      { integration: "mastra", feature: "agentic-chat" },
      { integration: "mastra", feature: "frontend-tools" },
      { integration: "langgraph-python", feature: "agentic-chat" },
    ];

    expect(
      scopeByIntegrationAndFeature(cells, {
        integration: "mastra",
        features: ["agentic-chat"],
      }),
    ).toEqual([{ integration: "mastra", feature: "agentic-chat" }]);
  });
});

describe("frontend matrix CLI on a Mac host", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let scratch: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "frontend-matrix-ci-"));
    Object.defineProperty(process, "platform", {
      ...platform,
      value: "darwin",
    });
  });

  afterEach(async () => {
    Object.defineProperty(process, "platform", platform);
    await rm(scratch, { recursive: true, force: true });
  });

  it("plans a local fixture without a browser", async () => {
    const catalog = join(scratch, "catalog.json");
    const output = join(scratch, "plan.json");
    const id = "react/mastra/agentic-chat";
    await writeFile(
      catalog,
      JSON.stringify({
        metadata: { runnable: 1 },
        cells: [
          {
            id,
            frontend: "react",
            integration: "mastra",
            feature: "agentic-chat",
            runnable: true,
          },
        ],
      }),
    );
    await main([
      "node",
      "frontend-matrix-ci",
      "plan",
      "--catalog",
      catalog,
      "--output",
      output,
      "--timings",
      join(scratch, "timings.json"),
      "--min-shards",
      "1",
      "--max-shards",
      "1",
    ]);
    expect(
      JSON.parse(await readFile(output, "utf8")).shards[0].cellIds,
    ).toEqual([id]);
  });

  it.each(["merge-shard", "aggregate", "pair", "compare"] as const)(
    "%s reports a missing file instead of a browser-policy error",
    async (command) => {
      const missing = join(scratch, "missing.json");
      const flags = {
        "merge-shard": ["--inputs", missing],
        aggregate: [
          "--catalog",
          missing,
          "--artifacts",
          scratch,
          "--timings-output",
          missing,
        ],
        pair: ["--pull-request", missing],
        compare: [
          "--baseline",
          missing,
          "--pull-request",
          missing,
          "--policy",
          missing,
        ],
      };
      await expect(
        main([
          "node",
          "frontend-matrix-ci",
          command,
          ...flags[command],
          "--output",
          join(scratch, "output.json"),
        ]),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("blocks browser execution before consuming inputs", async () => {
    const missing = join(scratch, "missing.json");
    await expect(
      main([
        "node",
        "frontend-matrix-ci",
        "run",
        "--plan",
        missing,
        "--catalog",
        missing,
        "--shard-index",
        "0",
        "--integration",
        "mastra",
        "--integration-base-url",
        "http://127.0.0.1",
        "--source-commit",
        "source",
        "--container-image-revision",
        "image",
        "--fixture-revision",
        "fixture",
        "--feature-contract-revision",
        "contract",
        "--output",
        missing,
      ]),
    ).rejects.toThrow(/Mac host browser execution is disabled/);
  });
});

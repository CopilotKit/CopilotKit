import { describe, expect, it } from "vitest";

import type { FrontendMatrixCell } from "./frontend-matrix.js";
import type {
  FrontendMatrixArtifact,
  MeasuredShardPlan,
} from "./frontend-matrix-runner.js";
import {
  aggregateFrontendMatrixArtifacts,
  backendUrlsFromRegistry,
  selectFrontendMatrixShard,
} from "./frontend-matrix-ci.js";
import {
  createFrontendMatrixArtifact,
  frontendEvidenceKey,
  mergeFrontendMatrixShardArtifacts,
} from "./frontend-matrix-runner.js";
import { frontendParityCellsFromAggregate } from "./frontend-parity-gate.js";
import {
  frontendToolsProof,
  TEST_DIGEST,
} from "../shared/cell-model/evidence-fixtures.js";

const CELLS: FrontendMatrixCell[] = [
  {
    id: "angular/langgraph-python/agentic-chat",
    frontend: "angular",
    integration: "langgraph-python",
    feature: "agentic-chat",
    featureTypes: ["agentic-chat"],
  },
  {
    id: "react/mastra/frontend-tools",
    frontend: "react",
    integration: "mastra",
    feature: "frontend-tools",
    featureTypes: ["frontend-tools"],
  },
];

const PLAN: MeasuredShardPlan = {
  schemaVersion: 1,
  targetDurationMs: 1_500_000,
  estimatedTotalDurationMs: 50_000,
  measuredCellCount: 0,
  defaultedCellCount: 2,
  shards: [
    {
      index: 0,
      estimatedDurationMs: 25_000,
      cellIds: [CELLS[0]!.id],
    },
    {
      index: 1,
      estimatedDurationMs: 25_000,
      cellIds: [CELLS[1]!.id],
    },
  ],
};

function artifact(
  index: number,
  cell: FrontendMatrixCell = CELLS[index]!,
): FrontendMatrixArtifact {
  return {
    schemaVersion: 1,
    sourceCommit: "abc123",
    containerImageRevision: "sha256:image",
    fixtureRevision: "fixture123",
    featureContractRevision: "contract123",
    shard: { index, count: 2 },
    startedAt: `2026-07-21T00:00:0${index}.000Z`,
    finishedAt: `2026-07-21T00:00:0${index + 1}.000Z`,
    summary: {
      total: 1,
      passed: 1,
      failed: 0,
      unverified: 0,
      p95CellDurationMs: 500,
    },
    cells: [
      {
        cellId: cell.id,
        frontend: cell.frontend,
        integration: cell.integration,
        feature: cell.feature,
        sourceCommit: "abc123",
        containerImageRevision: "sha256:image",
        fixtureRevision: "fixture123",
        featureContractRevision: "contract123",
        testIds: [`fm-${index}`],
        status: "passed",
        durationMs: 500,
        probes: [
          {
            featureType: cell.featureTypes[0]!,
            status: "passed",
            durationMs: 500,
            testId: `fm-${index}`,
          },
        ],
      },
    ],
  };
}

describe("frontend matrix CI contracts", () => {
  it("selects an exact shard only after validating complete plan coverage", () => {
    expect(selectFrontendMatrixShard(CELLS, PLAN, 1)).toEqual([CELLS[1]]);
    expect(() =>
      selectFrontendMatrixShard(
        CELLS,
        {
          ...PLAN,
          shards: [{ ...PLAN.shards[0]!, cellIds: ["unknown/cell"] }],
        },
        0,
      ),
    ).toThrow(/unknown.*cell/i);
  });

  it("derives only canonical HTTPS backend roots", () => {
    expect(
      backendUrlsFromRegistry({
        integrations: [
          {
            slug: "langgraph-python",
            backend_url:
              "https://showcase-langgraph-python-production.up.railway.app",
          },
        ],
      }),
    ).toEqual({
      "langgraph-python":
        "https://showcase-langgraph-python-production.up.railway.app",
    });
    expect(() =>
      backendUrlsFromRegistry({
        integrations: [
          { slug: "bad", backend_url: "http://127.0.0.1:8000/path" },
        ],
      }),
    ).toThrow(/canonical HTTPS root/i);
  });

  it("aggregates exact cell identities and produces measured timings", () => {
    const report = aggregateFrontendMatrixArtifacts(CELLS, [
      artifact(1),
      artifact(0),
    ]);

    expect(report.summary).toMatchObject({
      total: 2,
      passed: 1,
      failed: 0,
      // `frontend-tools` requires evidence, and this artifact has none.
      unverified: 1,
      p95ShardWallTimeMs: 1000,
    });
    expect(report.cells.map((cell) => cell.cellId)).toEqual(
      CELLS.map((cell) => cell.id).sort(),
    );
    expect(report.measurements.cellDurationsMs).toEqual({
      [CELLS[0]!.id]: 500,
      [CELLS[1]!.id]: 500,
    });
  });

  it("aggregates independent per-integration image shard groups", () => {
    const first = artifact(0);
    first.shard = { index: 0, count: 1 };
    first.containerImageRevision = "sha256:langgraph";
    first.cells[0]!.containerImageRevision = "sha256:langgraph";
    const second = artifact(1);
    second.shard = { index: 0, count: 1 };
    second.containerImageRevision = "sha256:mastra";
    second.cells[0]!.containerImageRevision = "sha256:mastra";

    const report = aggregateFrontendMatrixArtifacts(CELLS, [first, second]);

    expect(report.summary).toMatchObject({ total: 2, shardCount: 2 });
  });

  it("fails closed on duplicate, missing, or mismatched artifact identities", () => {
    const duplicateCell = artifact(1);
    duplicateCell.cells = artifact(0).cells;
    expect(() =>
      aggregateFrontendMatrixArtifacts(CELLS, [artifact(0), duplicateCell]),
    ).toThrow(/duplicate.*angular\/langgraph-python\/agentic-chat/i);

    const wrong = artifact(0);
    wrong.cells[0] = { ...wrong.cells[0]!, frontend: "react" };
    expect(() =>
      aggregateFrontendMatrixArtifacts(CELLS, [wrong, artifact(1)]),
    ).toThrow(/identity.*angular\/langgraph-python\/agentic-chat/i);
  });
});

describe("frontend matrix evidence (#8788)", () => {
  const STARTED = "2026-07-21T00:00:00.000Z";
  const OBSERVED = "2026-07-21T00:01:00.000Z";
  const FINISHED = "2026-07-21T00:02:00.000Z";
  type Binding = Parameters<typeof frontendToolsProof>[2];

  function cell(frontend: "react" | "angular"): FrontendMatrixCell {
    return {
      ...CELLS[1]!,
      id: `${frontend}/mastra/frontend-tools`,
      frontend,
    };
  }

  function shard(
    frontend: "react" | "angular",
    binding: Binding = {},
    change: Partial<FrontendMatrixArtifact> = {},
  ): FrontendMatrixArtifact {
    const target = cell(frontend);
    return {
      ...createFrontendMatrixArtifact({
        sourceCommit: "abc123",
        containerImageRevision: TEST_DIGEST,
        fixtureRevision: "fixture123",
        featureContractRevision: "contract123",
        shardIndex: 0,
        shardCount: 1,
        startedAt: STARTED,
        finishedAt: FINISHED,
        results: [
          {
            cell: target,
            status: "passed",
            durationMs: 1,
            probes: [
              {
                featureType: "frontend-tools",
                status: "passed",
                durationMs: 1,
                testId: "t",
                observedAt: OBSERVED,
                functional: frontendToolsProof(
                  frontendEvidenceKey(target.id, "frontend-tools"),
                  OBSERVED,
                  { frontend, runId: "42", ...binding },
                ),
              },
            ],
          },
        ],
      }),
      ...change,
    };
  }

  const aggregate = (
    frontend: "react" | "angular",
    artifact: FrontendMatrixArtifact,
  ) =>
    aggregateFrontendMatrixArtifacts([cell(frontend)], [artifact], {
      runId: "42",
    });

  it.each(["react", "angular"] as const)(
    "accepts complete %s evidence after a JSON round trip",
    (frontend) => {
      const artifact = JSON.parse(
        JSON.stringify(shard(frontend)),
      ) as FrontendMatrixArtifact;
      expect(aggregate(frontend, artifact).summary).toMatchObject({
        passed: 1,
        unverified: 0,
      });
      // No agent ids or prompts in a public artifact.
      expect(JSON.stringify(artifact)).not.toMatch(
        /agent-run|thread-1|message-0|sunset gradient/,
      );
    },
  );

  it.each<[string, Binding, Partial<FrontendMatrixArtifact>, string]>([
    ["React's proof", { frontend: "react" }, {}, "mismatched"],
    [
      "React's cell",
      { key: "frontend-matrix:react/mastra/frontend-tools/frontend-tools" },
      {},
      "mismatched",
    ],
    ["another workflow run", { runId: "41" }, {}, "mismatched"],
    [
      "another image",
      { deployedDigest: `sha256:${"b".repeat(64)}` },
      {},
      "mismatched",
    ],
    [
      "outside its shard's time window",
      {},
      { startedAt: "2026-07-21T00:01:30.000Z" },
      "stale",
    ],
  ])(
    "does not pass an Angular cell on %s",
    (_name, binding, change, reason) => {
      const report = aggregate("angular", shard("angular", binding, change));
      expect(report.summary).toMatchObject({
        total: 1,
        passed: 0,
        failed: 0,
        unverified: 1,
      });
      expect(report.cells[0]!.probes[0]).toMatchObject({
        status: "unverified",
        unverifiedReason: reason,
      });
    },
  );

  it("keeps a failed cell failed", () => {
    const artifact = shard("react", { runId: "41" });
    artifact.cells[0]!.status = "failed";
    expect(aggregate("react", artifact).summary).toMatchObject({
      failed: 1,
      unverified: 0,
    });
  });

  it("counts unverified cells when frontend phases are merged", () => {
    const artifact = shard("react");
    artifact.cells[0]!.status = "unverified";
    expect(mergeFrontendMatrixShardArtifacts([artifact]).summary).toMatchObject(
      { total: 1, passed: 0, failed: 0, unverified: 1 },
    );
  });

  it("gives the parity gate a verified status, also for older reports", () => {
    const report = aggregate("react", shard("react"));
    expect(frontendParityCellsFromAggregate(report)[0]!.status).toBe("passed");
    delete report.cells[0]!.probes[0]!.functional;
    expect(frontendParityCellsFromAggregate(report)[0]!.status).toBe(
      "unverified",
    );
  });
});

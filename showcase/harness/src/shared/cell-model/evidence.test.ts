import { describe, expect, it } from "vitest";
import {
  EVIDENCE_DEFINITIONS,
  EVIDENCE_MAX_AGE_MS,
  EVIDENCE_REVISIONS,
  unverifiedReason,
} from "./evidence.js";
import {
  frontendToolsProof,
  TEST_DIGEST,
  TEST_RUN_ID,
} from "./evidence-fixtures.js";
import { buildCellModel } from "./cell-model.js";
import { resolveCell } from "./live-status.js";
import type { StatusRow } from "./live-status.js";

const KEY = "d6:mastra/frontend-tools";
const AT = "2026-07-21T00:01:00.000Z";
type Proof = ReturnType<typeof frontendToolsProof>;

const EXPECTED = {
  runId: TEST_RUN_ID,
  deployedDigest: TEST_DIGEST,
  frontend: "react",
  revision: EVIDENCE_REVISIONS["frontend-tools"],
};

function check(
  change: (proof: Proof) => unknown = (proof) => proof,
  observation: { key?: string; observedAt?: string; state?: string } = {},
  expected?: Parameters<typeof unverifiedReason>[1],
) {
  const proof = frontendToolsProof(KEY, AT);
  const changed = change(proof);
  return unverifiedReason(
    {
      key: KEY,
      state: "green",
      observedAt: AT,
      ...observation,
      signal: { functional: changed === undefined ? proof : changed },
    },
    expected,
  );
}

describe("unverifiedReason", () => {
  it("accepts a complete proof, also in PocketBase's date format", () => {
    expect(check()).toBeNull();
    expect(check(undefined, {}, EXPECTED)).toBeNull();
    expect(
      check(undefined, { observedAt: "2026-07-21 00:01:00.000Z" }),
    ).toBeNull();
  });

  it.each<[string, (proof: Proof) => unknown]>([
    ["missing", () => null],
    ["legacy", (p) => ({ ...p, binding: undefined })],
    ["diagnostic", (p) => ({ ...p, surface: "direct" })],
    ["retried", (p) => ({ ...p, attempts: 2 })],
    ["partial", (p) => ({ ...p, disposition: "unverified" })],
    ["partial", (p) => void p.actions.pop()],
    ["partial", (p) => void p.successfulActionIds.pop()],
    [
      "partial",
      (p) => ({ ...p, actions: [p.actions[1], p.actions[0], p.actions[2]] }),
    ],
    ["partial", (p) => void (p.actions[1]!.dispatch = false)],
    ["partial", (p) => void (p.actions[1]!.terminal = false)],
    ["partial", (p) => void (p.actions[1]!.result = false)],
    ["partial", (p) => void (p.actions[1]!.prompt = "something else")],
    ["partial", (p) => void (p.actions[1]!.terminalMessageId = "other")],
    [
      "partial",
      (p) => {
        p.actions[1]!.emittedMessageId = p.actions[0]!.emittedMessageId;
        p.actions[1]!.terminalMessageId = p.actions[0]!.emittedMessageId;
      },
    ],
    ["mismatched", (p) => void (p.binding.key = "d6:agno/frontend-tools")],
    ["mismatched", (p) => void (p.binding.key = "d5:mastra/frontend-tools")],
    ["mismatched", (p) => void (p.binding.frontend = "angular")],
    ["mismatched", (p) => void (p.binding.revision = "frontend-tools-v0+x")],
    ["mismatched", (p) => void (p.binding.deployedDigest = "latest")],
    ["mismatched", (p) => void (p.binding.runId = "")],
    ["stale", (p) => void (p.binding.observedAt = "2026-07-20T00:01:00.000Z")],
  ])("reports %s evidence (case %#)", (reason, change) => {
    expect(check(change)).toBe(reason);
  });

  it("rejects old actions attached to a new observation", () => {
    const later = new Date(
      Date.parse(AT) + EVIDENCE_MAX_AGE_MS + 1000,
    ).toISOString();
    expect(
      check((p) => void (p.binding.observedAt = later), { observedAt: later }),
    ).toBe("stale");
  });

  it.each([
    ["runId", "run-2"],
    ["deployedDigest", `sha256:${"b".repeat(64)}`],
    ["revision", "frontend-tools-v2+x"],
    // Unknown to the checker is a mismatch, not a wildcard.
    ["deployedDigest", undefined],
  ])("rejects proof that differs from the expected %s (%s)", (field, value) => {
    expect(check(undefined, {}, { ...EXPECTED, [field]: value })).toBe(
      "mismatched",
    );
  });

  it("leaves failures and features without a definition alone", () => {
    expect(check(() => null, { state: "red" })).toBeNull();
    expect(check(() => null, { key: "d6:mastra/agentic-chat" })).toBeNull();
    expect(check(() => null, { key: "e2e:mastra/frontend-tools" })).toBeNull();
    expect(check(() => null, { key: "d6:mastra/toString" })).toBeNull();
    expect(Object.keys(EVIDENCE_DEFINITIONS)).toEqual(["frontend-tools"]);
  });

  it("reports an aggregate that names unverified features", () => {
    const aggregate = (signal: unknown) =>
      unverifiedReason({
        key: "d6:mastra",
        state: "green",
        signal,
        observedAt: AT,
      });
    expect(aggregate({ unverified: ["frontend-tools"] })).toBe("partial");
    expect(aggregate({ skipped: ["frontend-tools"] })).toBeNull();
    expect(aggregate(null)).toBeNull();
  });
});

describe("the cell model", () => {
  const NOW = Date.parse(AT) + 60_000;
  function row(
    dimension: string,
    suffix: string,
    state: StatusRow["state"],
    signal: unknown = null,
  ): [string, StatusRow] {
    const key = `${dimension}:mastra${suffix}`;
    return [
      key,
      {
        id: key,
        key,
        dimension,
        state,
        signal,
        observed_at: AT,
        transitioned_at: AT,
        fail_count: state === "red" ? 3 : 0,
        first_failure_at: state === "red" ? AT : null,
      },
    ];
  }
  const proven = (dimension: string, feature: string) =>
    row(dimension, `/${feature}`, "green", {
      functional: frontendToolsProof(`${dimension}:mastra/${feature}`, AT),
    });
  const model = (feature: string, d6: [string, StatusRow]) =>
    buildCellModel(
      new Map([
        row("health", "", "green"),
        row("chat", "", "green"),
        row("e2e", `/${feature}`, "green"),
        proven("d5", feature),
        d6,
      ]),
      {
        slug: "mastra",
        featureId: feature,
        isSupported: true,
        isWired: true,
      },
      NOW,
    );

  it("shows a verified pass as green", () => {
    const cell = model("frontend-tools", proven("d6", "frontend-tools"));
    expect(cell.chipColor).toBe("green");
    expect(cell.unverified).toBeUndefined();
  });

  it("does not show a green row without evidence as green", () => {
    const cell = model("frontend-tools", row("d6", "/frontend-tools", "green"));
    expect(cell.chipColor).not.toBe("green");
    expect(cell.d6?.status).not.toBe("green");
    expect(cell.unverified).toEqual(["D6"]);
  });

  it("keeps an unregistered feature green without evidence", () => {
    const cell = model("agentic-chat", row("d6", "/agentic-chat", "green"));
    expect(cell.chipColor).toBe("green");
  });

  it("gives the reason on the badge", () => {
    const cell = resolveCell(
      new Map([row("d6", "/frontend-tools", "green")]),
      "mastra",
      "frontend-tools",
      { now: NOW },
    );
    expect(cell.d6).toMatchObject({
      tone: "gray",
      unverified: "missing",
      tooltip: "d6 not verified — missing evidence",
    });
  });
});

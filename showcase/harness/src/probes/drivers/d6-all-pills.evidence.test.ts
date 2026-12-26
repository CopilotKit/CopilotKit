/**
 * What the D5/D6 driver records for a feature that requires evidence (#8788).
 * Only the browser conversation is faked; `d6-all-pills.test.ts` covers the
 * driver itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import type { ProbeContext, ProbeResult } from "../../types/index.js";
import {
  FRONTEND_TOOLS_CANONICAL,
  unverifiedReason,
} from "../../shared/cell-model/evidence.js";
import {
  frontendToolsProof,
  TEST_DIGEST,
  TEST_RUN_ID,
} from "../../shared/cell-model/evidence-fixtures.js";
import type { ConversationResult } from "../helpers/conversation-runner.js";
import {
  __clearD5RegistryForTesting,
  registerD5Script,
} from "../helpers/d5-registry.js";
import type { D5Script } from "../helpers/d5-registry.js";

const { runConversation } = vi.hoisted(() => ({ runConversation: vi.fn() }));
vi.mock("../helpers/conversation-runner.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runConversation,
}));
vi.mock("../helpers/public-buttons.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  observePublicTransport: () => () => ({}),
  publicSurface: async (page: unknown) => page,
}));

import { createE2eFullDriver } from "./d6-all-pills.js";
import type { E2eFullAggregateSignal } from "./d6-all-pills.js";

const NOW = "2026-07-21T00:01:00.000Z";
const KEY = "d6:mastra/frontend-tools";

function conversation(change: Partial<ConversationResult> = {}) {
  const { binding: _binding, ...functional } = frontendToolsProof(KEY, NOW);
  return {
    turns_completed: 3,
    total_turns: 3,
    turn_durations_ms: [1, 1, 1],
    functional,
    ...change,
  };
}

async function run(
  input: Record<string, unknown> = {},
  goto: () => Promise<unknown> = async () => ({ ok: () => true }),
  publicUrl: string | undefined = "http://localhost:3000",
) {
  const page = {
    goto,
    waitForSelector: async () => {},
    waitForFunction: async () => {},
    fill: async () => {},
    press: async () => {},
    click: async () => {},
    evaluate: async () => ({}),
    close: async () => {},
  };
  const rows: ProbeResult[] = [];
  const ctx: ProbeContext = {
    now: () => new Date(NOW),
    logger,
    env: publicUrl ? { SHOWCASE_PUBLIC_URL: publicUrl } : {},
    runId: TEST_RUN_ID,
    writer: {
      write: async (row) => {
        rows.push(row);
        return undefined as never;
      },
    },
  };
  const script: D5Script = {
    featureTypes: ["frontend-tools"],
    fixtureFile: "frontend-tools.json",
    canonical: FRONTEND_TOOLS_CANONICAL,
    buildTurns: () => [],
  };
  const driver = createE2eFullDriver({
    launcher: async () => ({
      newContext: async () => ({
        newPage: async () => ({ ...page, publicPage: page }) as never,
        close: async () => {},
      }),
      close: async () => {},
    }),
    scriptLoader: async () => registerD5Script(script),
  });
  const aggregate = await driver.run(ctx, {
    key: "d6:mastra",
    backendUrl: "http://localhost:3104",
    features: ["frontend-tools"],
    deployedDigest: TEST_DIGEST,
    shape: "package",
    ...input,
  });
  return {
    aggregate: aggregate as ProbeResult<E2eFullAggregateSignal>,
    row: rows.find((candidate) => candidate.key === KEY)!,
  };
}

describe("D6 evidence", () => {
  beforeEach(() => {
    __clearD5RegistryForTesting();
    vi.useFakeTimers({ toFake: ["Date"] });
    runConversation.mockReset().mockImplementation(async () => conversation());
  });
  afterEach(() => vi.useRealTimers());

  it("binds a clean preview run to its cell, run and image", async () => {
    const { aggregate, row } = await run();
    expect(row.state).toBe("green");
    expect(row.signal).toMatchObject({
      functional: {
        surface: "preview",
        attempts: 1,
        binding: {
          key: KEY,
          observedAt: row.observedAt,
          runId: TEST_RUN_ID,
          deployedDigest: TEST_DIGEST,
          frontend: "react",
        },
      },
    });
    expect(unverifiedReason(row)).toBeNull();
    expect(aggregate.signal.passed).toBe(1);
    expect(aggregate.signal.unverified).toBeUndefined();
  });

  it("does not count a run without a known image", async () => {
    const { aggregate, row } = await run({ deployedDigest: undefined });
    expect(unverifiedReason(row)).toBe("mismatched");
    expect(aggregate.state).toBe("green");
    expect(aggregate.signal).toMatchObject({
      passed: 0,
      failed: [],
      unverified: ["frontend-tools"],
    });
  });

  it("does not count a run that skipped the public preview", async () => {
    const { aggregate, row } = await run({}, undefined, "");
    expect(unverifiedReason(row)).toBe("diagnostic");
    expect(aggregate.signal.passed).toBe(0);
  });

  it("does not count a pass that needed a second navigation", async () => {
    let calls = 0;
    const { aggregate, row } = await run({}, async () => {
      calls += 1;
      if (calls > 1) return { ok: () => true };
      // The driver retries only a navigation that failed slowly.
      vi.setSystemTime(Date.now() + 5_000);
      throw new Error("navigation timeout");
    });
    expect(calls).toBe(2);
    expect(row.state).toBe("green");
    expect(unverifiedReason(row)).toBe("retried");
    expect(aggregate.signal.passed).toBe(0);
  });

  it("keeps a genuine failure a failure", async () => {
    runConversation.mockImplementation(async () =>
      conversation({ failure_turn: 2, error: "wrong background" }),
    );
    const { aggregate, row } = await run();
    expect(row.state).toBe("red");
    expect(aggregate.signal).toMatchObject({
      passed: 0,
      failed: ["frontend-tools"],
    });
    expect(aggregate.signal.unverified).toBeUndefined();
  });
});

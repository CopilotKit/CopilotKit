/**
 * pb-writer-fetch-login-refused.test.ts — how the writer reports a login that
 * PocketBase refuses.
 *
 * A deployed demo flushes about once a second and shares one writer for the
 * life of the process, so a wrong `CVDIAG_WRITER_KEY` used to log the same
 * warning on every flush. The refusal must be logged once, while failures that
 * can clear up by themselves (an outage, a rejected row) stay visible.
 *
 * Runs against a stubbed `fetch`, so it needs no `pocketbase` binary. The suite
 * covers the canonical writer AND each copy staged into an integration, because
 * the staged copy is the one that is deployed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as canonical from "./pb-writer-fetch.js";
import * as builtInAgent from "../../../integrations/built-in-agent/src/cvdiag/pb-writer-fetch.js";
import * as claudeSdk from "../../../integrations/claude-sdk-typescript/src/cvdiag/pb-writer-fetch.js";
import * as cloudflareAgents from "../../../integrations/cloudflare-agents/src/cvdiag/pb-writer-fetch.js";
import * as langgraph from "../../../integrations/langgraph-typescript/src/cvdiag/pb-writer-fetch.js";
import * as mastra from "../../../integrations/mastra/src/cvdiag/pb-writer-fetch.js";
import * as strands from "../../../integrations/strands-typescript/src/cvdiag/pb-writer-fetch.js";
import type { FetchLike } from "./pb-writer-fetch.js";
import type { CvdiagEnvelope } from "./schema.js";

const REFUSED = {
  status: 400,
  // PocketBase ends its JSON with a newline.
  body: '{"code":400,"message":"Failed to authenticate.","data":{}}\n',
};
const LOGIN_OK = { status: 200, body: '{"token":"fresh-token"}' };
const CREATED = { status: 200, body: "{}" };
const CREATE_DENIED = { status: 400, body: '{"code":400}' };

type Reply = { status: number; body: string } | "network-error";

/** A PocketBase stub: `login` and `create` decide each reply. */
function stubPocketBase(replies: {
  login: () => Reply;
  create?: (bearer: string | undefined) => Reply;
}) {
  const calls = { login: 0, create: 0 };
  const fetchImpl: FetchLike = async (url, init) => {
    const isLogin = url.endsWith("/auth-with-password");
    calls[isLogin ? "login" : "create"] += 1;
    const reply = isLogin
      ? replies.login()
      : (replies.create?.(init?.headers?.["authorization"]) ?? CREATED);
    if (reply === "network-error") throw new Error("connect ECONNREFUSED");
    return {
      ok: reply.status < 400,
      status: reply.status,
      text: async () => reply.body,
    };
  };
  return { calls, fetchImpl };
}

function makeEnvelope(testId: string): CvdiagEnvelope {
  return {
    schema_version: 1,
    test_id: testId,
    trace_id: testId,
    span_id: "0123456789abcdef",
    parent_span_id: null,
    layer: "backend",
    boundary: "backend.agent.enter",
    slug: "demo",
    demo: "demo",
    ts: "2026-12-28T00:00:00.000Z",
    mono_ns: 1,
    duration_ms: null,
    outcome: "info",
    edge_headers: {
      "cf-ray": null,
      "cf-mitigated": null,
      "cf-cache-status": null,
      "x-railway-edge": null,
      "x-railway-request-id": null,
      "x-hikari-trace": null,
      "retry-after": null,
      via: null,
      server: null,
    },
    metadata: {},
  };
}

const batch = ["a", "b", "c"].map(makeEnvelope);

describe.each([
  ["canonical", canonical],
  ["built-in-agent", builtInAgent],
  ["claude-sdk-typescript", claudeSdk],
  ["cloudflare-agents", cloudflareAgents],
  ["langgraph-typescript", langgraph],
  ["mastra", mastra],
  ["strands-typescript", strands],
])(
  "CvdiagFetchPbWriter refused login (%s)",
  (_name, { CvdiagFetchPbWriter }) => {
    let warnings: string[];

    beforeEach(() => {
      warnings = [];
      vi.spyOn(console, "warn").mockImplementation((line: string) => {
        warnings.push(line);
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const makeWriter = (fetchImpl: FetchLike) =>
      new CvdiagFetchPbWriter({
        baseUrl: "http://pb.test",
        writerKey: "secret-writer-key",
        fetchImpl,
      });

    it("logs a refused login once across flushes, without the key", async () => {
      const pb = stubPocketBase({ login: () => REFUSED });
      const writer = makeWriter(pb.fetchImpl);

      for (let i = 0; i < 5; i += 1) await writer.writeBatch(batch);

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("boundary=auth");
      expect(warnings[0]).toContain("auth failed status=400");
      expect(warnings[0]).toContain("CVDIAG_WRITER_KEY");
      expect(warnings[0]).not.toContain("secret-writer-key");
      expect(warnings[0]).not.toContain("\n");
      expect(pb.calls.create).toBe(0);
    });

    it("logs once when several requests flush at the same time", async () => {
      const pb = stubPocketBase({ login: () => REFUSED });
      const writer = makeWriter(pb.fetchImpl);

      await Promise.all([1, 2, 3].map(() => writer.writeBatch(batch)));

      expect(warnings).toHaveLength(1);
    });

    it("keeps trying to log in, so a corrected password takes effect", async () => {
      let login: Reply = REFUSED;
      const pb = stubPocketBase({ login: () => login });
      const writer = makeWriter(pb.fetchImpl);

      await writer.writeBatch(batch);
      login = LOGIN_OK;
      await writer.writeBatch(batch);

      expect(pb.calls).toEqual({ login: 2, create: 3 });
      expect(warnings).toHaveLength(1);
    });

    it("logs a new refusal after a login that worked, and stops the batch", async () => {
      let login: Reply = REFUSED;
      let tokenValid = true;
      const pb = stubPocketBase({
        login: () => login,
        create: () => (tokenValid ? CREATED : CREATE_DENIED),
      });
      const writer = makeWriter(pb.fetchImpl);

      await writer.writeBatch(batch);
      login = LOGIN_OK;
      await writer.writeBatch(batch);
      // The key is rotated: the cached token and the password both stop working.
      login = REFUSED;
      tokenValid = false;
      const before = { ...pb.calls };
      await writer.writeBatch(batch);
      await writer.writeBatch(batch);

      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toContain("auth failed status=400");
      // One denied create, then one login per batch — not one per event.
      expect(pb.calls.create - before.create).toBe(1);
      expect(pb.calls.login - before.login).toBe(2);
    });

    it.each<[string, Reply, string]>([
      ["an outage", "network-error", "transport error"],
      ["a server error", { status: 503, body: "" }, "auth failed status=503"],
      ["a rate limit", { status: 429, body: "" }, "auth failed status=429"],
    ])(
      "still logs every failed login during %s",
      async (_case, reply, text) => {
        const pb = stubPocketBase({ login: () => reply });
        const writer = makeWriter(pb.fetchImpl);

        await writer.writeBatch(batch);
        await writer.writeBatch(batch);

        expect(warnings).toHaveLength(2);
        for (const line of warnings) expect(line).toContain(text);
      },
    );

    it("still logs each rejected row when the login works", async () => {
      const pb = stubPocketBase({
        login: () => LOGIN_OK,
        create: () => CREATE_DENIED,
      });
      const writer = makeWriter(pb.fetchImpl);

      await writer.writeBatch(batch);

      expect(warnings).toHaveLength(3);
      for (const line of warnings) {
        expect(line).toContain("create failed after re-auth status=400");
      }
    });
  },
);

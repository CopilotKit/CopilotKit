import { describe, it, expect, vi, afterEach } from "vitest";
import { buildServer } from "./server.js";
import {
  MissingAuthTokenError,
  READ_AUTH_REJECT_LOG_INTERVAL_MS,
} from "./auth.js";
import { logger } from "../logger.js";
import { createMetricsRegistry } from "./metrics.js";
import type { PbClient } from "../storage/pb-client.js";
import { canonicalPayload, computeSignature } from "./hmac.js";

const READ_TOKEN = "test-read-token";
const READ_AUTH = { Authorization: `Bearer ${READ_TOKEN}` };

// Every string reachable from `value` (logger arguments, counter labels),
// read raw. A JSON.stringify check would escape control characters and
// could miss a leaked token that contains one.
function rawStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) {
    for (const v of value) rawStrings(v, out);
  } else if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) rawStrings(v, out);
  }
  return out;
}

function fakePb(healthy: boolean): PbClient {
  return {
    getOne: async () => null,
    getFirst: async () => null,
    list: async () => ({
      page: 1,
      perPage: 0,
      totalPages: 0,
      totalItems: 0,
      items: [],
    }),
    create: async () => ({}) as never,
    update: async () => ({}) as never,
    upsertByField: async () => ({}) as never,
    delete: async () => {},
    deleteByFilter: async () => 0,
    health: async () => healthy,
    createBackup: async () => {},
    downloadBackup: async () => new Uint8Array(),
    deleteBackup: async () => {},
  };
}

describe("http/server", () => {
  it("GET /health returns 200 when pb up, loop alive, rules>0", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      pb: string;
      rules: number;
    };
    expect(body.status).toBe("ok");
    expect(body.pb).toBe("ok");
    expect(body.rules).toBe(1);
  });

  it("GET /health returns 503 with loop:no-jobs when scheduler has zero entries", async () => {
    // Regression: if rule-loader crashes or loads zero rules, the HTTP
    // server still reports healthy because loopAlive/schedulerStarted
    // don't care about job count. Require schedulerJobCount > 0 so
    // this pathological state surfaces in /health.
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerStarted: () => true,
      schedulerJobCount: () => 0,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      loop: string;
      status: string;
      schedulerJobs: number;
    };
    expect(body.loop).toBe("no-jobs");
    expect(body.schedulerJobs).toBe(0);
    expect(body.status).toBe("degraded");
  });

  it("GET /health returns 503 with loop:stopped when schedulerIsStopped is true even if alive was never flipped", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true, // legacy flag, still true
      schedulerStarted: () => true,
      schedulerIsStopped: () => true, // but scheduler.stop() completed
      schedulerJobCount: () => 0,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { loop: string };
    expect(body.loop).toBe("stopped");
  });

  it("GET /health returns 200 when all scheduler signals are healthy", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 3,
      loopAlive: () => true,
      schedulerStarted: () => true,
      schedulerIsStopped: () => false,
      schedulerJobCount: () => 5,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      loop: string;
      schedulerJobs: number;
    };
    expect(body.loop).toBe("ok");
    expect(body.schedulerJobs).toBe(5);
  });

  it("GET /health returns 503 when pb down", async () => {
    const app = buildServer({
      pb: fakePb(false),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
  });

  it("GET /health returns 503 when no rules loaded", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 0,
      loopAlive: () => true,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
  });

  it("GET /health returns 503 when loop not alive", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => false,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
  });

  it("GET /health reports loop:starting (503) when scheduler has not started", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerStarted: () => false,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { loop: string; status: string };
    expect(body.loop).toBe("starting");
    expect(body.status).toBe("degraded");
  });

  it("GET /health reports loop:ok when scheduler has started and is alive", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerStarted: () => true,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { loop: string };
    expect(body.loop).toBe("ok");
  });

  it("GET /health reports loop:stopped (503) when loop explicitly stopped even if started", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => false,
      schedulerStarted: () => true,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { loop: string };
    expect(body.loop).toBe("stopped");
  });

  it("GET /health (control-plane role) returns 200 with rules=0 when pb/loop/scheduler ok", async () => {
    // The control-plane is a scheduler/queue/aggregator — it legitimately
    // owns NO probe rules, only the single fleet-job-producer scheduler
    // entry. The default `rules > 0` gate is wrong for that role; with
    // role:"control-plane" the endpoint reports healthy on its real
    // liveness signals (pb ok, scheduler started + alive, schedulerJobs>0)
    // WITHOUT requiring rules.
    const app = buildServer({
      pb: fakePb(true),
      logger,
      role: "control-plane",
      ruleCount: () => 0,
      loopAlive: () => true,
      schedulerStarted: () => true,
      schedulerIsStopped: () => false,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      rules: number;
      loop: string;
      schedulerJobs: number;
    };
    expect(body.status).toBe("ok");
    expect(body.rules).toBe(0);
    expect(body.loop).toBe("ok");
    expect(body.schedulerJobs).toBe(1);
  });

  it("GET /health (control-plane role) still returns 503 when pb is down", async () => {
    const app = buildServer({
      pb: fakePb(false),
      logger,
      role: "control-plane",
      ruleCount: () => 0,
      loopAlive: () => true,
      schedulerStarted: () => true,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; pb: string };
    expect(body.status).toBe("degraded");
    expect(body.pb).toBe("down");
  });

  it("GET /health (control-plane role) still returns 503 when scheduler has no jobs", async () => {
    // Even role-aware, the control-plane MUST surface a dead scheduler: if
    // the fleet-job-producer entry is missing (schedulerJobs==0) nothing
    // ticks, so /health must report degraded regardless of the rules gate.
    const app = buildServer({
      pb: fakePb(true),
      logger,
      role: "control-plane",
      ruleCount: () => 0,
      loopAlive: () => true,
      schedulerStarted: () => true,
      schedulerJobCount: () => 0,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; loop: string };
    expect(body.status).toBe("degraded");
    expect(body.loop).toBe("no-jobs");
  });

  it("GET /health (control-plane role) still returns 503 when loop not alive", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      role: "control-plane",
      ruleCount: () => 0,
      loopAlive: () => false,
      schedulerStarted: () => true,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("degraded");
  });

  it("GET /health (worker/default role) still requires rules>0 (regression guard)", async () => {
    // The role-aware change must NOT loosen the worker/legacy path: with no
    // role (or a non-control-plane role) the rules>0 gate stays in force.
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 0,
      loopAlive: () => true,
      schedulerStarted: () => true,
      schedulerJobCount: () => 1,
    });
    const res = await app.request("/health");
    expect(res.status).toBe(503);
  });

  it("GET /metrics exposes Prometheus-format counters when metrics is provided", async () => {
    const metrics = createMetricsRegistry();
    metrics.inc("probe_runs", { dimension: "smoke" });
    metrics.inc("hmac_failures");
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerJobCount: () => 1,
      metrics,
      readToken: READ_TOKEN,
    });
    const res = await app.request("/metrics", { headers: READ_AUTH });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const body = await res.text();
    expect(body).toContain('showcase_harness_probe_runs{dimension="smoke"} 1');
    expect(body).toContain("showcase_harness_hmac_failures 1");
  });

  it("GET /metrics returns 404 when metrics registry is absent", async () => {
    const app = buildServer({
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerJobCount: () => 1,
      readToken: READ_TOKEN,
    });
    const res = await app.request("/metrics", { headers: READ_AUTH });
    expect(res.status).toBe(404);
  });

  it("fleet-runs routes mount when fleetRuns deps supplied and are absent otherwise", async () => {
    const summaryBody = { families: [], workers: [] };
    const base = {
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerJobCount: () => 1,
      readToken: READ_TOKEN,
    };
    const withRoutes = buildServer({
      ...base,
      fleetRuns: {
        summary: { get: async () => summaryBody },
        pb: fakePb(true),
        schedules: [],
        scheduler: { nextRunAt: () => null },
        workerStaleAfterMs: 180_000,
        logger,
      },
    });
    const mounted = await withRoutes.request("/api/runs", {
      headers: READ_AUTH,
    });
    expect(mounted.status).toBe(200);
    expect(await mounted.json()).toEqual(summaryBody);
    const without = buildServer(base);
    const absent = await without.request("/api/runs", { headers: READ_AUTH });
    expect(absent.status).toBe(404);
  });

  it("GET /health carries fleetRuns.lastEvaluatedAt when wired, omits it otherwise", async () => {
    const evaluatedAtMs = Date.parse("2026-06-10T18:00:00.000Z");
    const base = {
      pb: fakePb(true),
      logger,
      ruleCount: () => 1,
      loopAlive: () => true,
      schedulerJobCount: () => 1,
    };
    const wired = buildServer({
      ...base,
      fleetRunsLastEvaluatedAt: () => evaluatedAtMs,
    });
    const res = await wired.request("/health");
    const body = (await res.json()) as {
      fleetRuns?: { lastEvaluatedAt: string | null };
    };
    expect(body.fleetRuns?.lastEvaluatedAt).toBe(
      new Date(evaluatedAtMs).toISOString(),
    );
    // Null stamp (monitor constructed but never evaluated) serializes null.
    const nullWired = buildServer({
      ...base,
      fleetRunsLastEvaluatedAt: () => null,
    });
    const nullBody = (await (await nullWired.request("/health")).json()) as {
      fleetRuns?: { lastEvaluatedAt: string | null };
    };
    expect(nullBody.fleetRuns).toEqual({ lastEvaluatedAt: null });
    // Absent callback → no fleetRuns field at all.
    const plain = buildServer(base);
    const plainBody = (await (await plain.request("/health")).json()) as {
      fleetRuns?: unknown;
    };
    expect(plainBody.fleetRuns).toBeUndefined();
  });

  describe("read auth (GET /api/* and /metrics)", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    const summaryBody = { families: [], workers: [] };
    function readApp(readToken: string | undefined) {
      return buildServer({
        pb: fakePb(true),
        logger,
        ruleCount: () => 1,
        loopAlive: () => true,
        schedulerJobCount: () => 1,
        metrics: createMetricsRegistry(),
        webhookSecrets: ["test-shared-secret"],
        fleetRuns: {
          summary: { get: async () => summaryBody },
          pb: fakePb(true),
          schedules: [],
          scheduler: { nextRunAt: () => null },
          workerStaleAfterMs: 180_000,
          logger,
        },
        readToken,
      });
    }
    const READ_PATHS = [
      "/metrics",
      "/api/runs",
      "/api/matrix",
      "/api/compatibility",
    ];

    it.each(READ_PATHS)("GET %s without a token returns 401", async (path) => {
      const res = await readApp(READ_TOKEN).request(path);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    });

    it.each(READ_PATHS)(
      "GET %s with a wrong token returns 401",
      async (path) => {
        const res = await readApp(READ_TOKEN).request(path, {
          headers: { Authorization: "Bearer not-the-read-token" },
        });
        expect(res.status).toBe(401);
      },
    );

    it.each(READ_PATHS)(
      "GET %s with the read token returns 200",
      async (path) => {
        const res = await readApp(READ_TOKEN).request(path, {
          headers: READ_AUTH,
        });
        expect(res.status).toBe(200);
      },
    );

    it("HEAD on a read route needs the token too", async () => {
      const res = await readApp(READ_TOKEN).request("/api/runs", {
        method: "HEAD",
      });
      expect(res.status).toBe(401);
    });

    it("HEAD on a read route with the read token returns 200", async () => {
      const res = await readApp(READ_TOKEN).request("/api/runs", {
        method: "HEAD",
        headers: READ_AUTH,
      });
      expect(res.status).toBe(200);
    });

    it("accepts a lowercase `bearer` scheme (RFC 6750 §2.1)", async () => {
      const res = await readApp(READ_TOKEN).request("/api/runs", {
        headers: { Authorization: `bearer ${READ_TOKEN}` },
      });
      expect(res.status).toBe(200);
    });

    it("trims a padded configured read token before comparing", async () => {
      const app = readApp(`  ${READ_TOKEN}\t`);
      expect(
        (await app.request("/api/runs", { headers: READ_AUTH })).status,
      ).toBe(200);
    });

    it.each(READ_PATHS)(
      "GET %s fails closed (401) when no read token is configured",
      async (path) => {
        const app = readApp(undefined);
        expect((await app.request(path)).status).toBe(401);
        expect((await app.request(path, { headers: READ_AUTH })).status).toBe(
          401,
        );
      },
    );

    it("unconfigured read token: same 401 body as a wrong token, logged once", async () => {
      const errors: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const spyLogger = {
        ...logger,
        error: (msg: string, meta?: Record<string, unknown>) => {
          errors.push({ msg, meta });
        },
      };
      const unconfigured = buildServer({
        pb: fakePb(true),
        logger: spyLogger,
        ruleCount: () => 1,
        loopAlive: () => true,
        schedulerJobCount: () => 1,
        metrics: createMetricsRegistry(),
      });
      const first = await unconfigured.request("/api/matrix", {
        headers: READ_AUTH,
      });
      const second = await unconfigured.request("/metrics");
      const wrong = await readApp(READ_TOKEN).request("/api/matrix", {
        headers: { Authorization: "Bearer not-the-read-token" },
      });
      // The client cannot tell "unconfigured" from "wrong token".
      expect(first.status).toBe(401);
      expect(second.status).toBe(401);
      expect(await first.json()).toEqual(await wrong.json());
      // The operator can: one log line per server instance (one per process
      // in production), not one per request.
      const unconfiguredLogs = errors.filter(
        (e) => e.msg === "http.read-auth-unconfigured",
      );
      expect(unconfiguredLogs).toHaveLength(1);
      expect(unconfiguredLogs[0].meta).toMatchObject({
        method: "GET",
        path: "/api/matrix",
      });
      // A `msg` meta key would overwrite the event name in the JSON logger.
      expect(unconfiguredLogs[0].meta).not.toHaveProperty("msg");
    });

    describe("rejected reads are counted and logged at a limited rate", () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      function countingApp(readToken: string | undefined) {
        const warn = vi.fn();
        const error = vi.fn();
        const metrics = createMetricsRegistry();
        const app = buildServer({
          pb: fakePb(true),
          logger: { ...logger, warn, error },
          ruleCount: () => 1,
          loopAlive: () => true,
          schedulerJobCount: () => 1,
          metrics,
          readToken,
        });
        const rejections = (reason: string): number =>
          metrics
            ._counters()
            .get("read_auth_rejections")
            ?.get(`reason=${reason}`)?.value ?? 0;
        return { app, warn, error, metrics, rejections };
      }

      it("counts each rejection by reason and exposes it on /metrics", async () => {
        const { app, rejections } = countingApp(READ_TOKEN);
        await app.request("/api/runs");
        await app.request("/metrics", {
          headers: { Authorization: "Basic dXNlcjpwYXNz" },
        });
        await app.request("/api/matrix", {
          headers: { Authorization: "Bearer wrong-guess" },
        });
        await app.request("/api/matrix", {
          headers: { Authorization: "Bearer wrong-guess-2" },
        });
        expect(rejections("missing")).toBe(1);
        expect(rejections("malformed")).toBe(1);
        expect(rejections("mismatch")).toBe(2);

        const res = await app.request("/metrics", { headers: READ_AUTH });
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).toContain(
          "# TYPE showcase_harness_read_auth_rejections counter",
        );
        expect(body).toContain(
          'showcase_harness_read_auth_rejections{reason="mismatch"} 2',
        );
      });

      it("does not count or log an accepted read", async () => {
        const { app, warn, metrics } = countingApp(READ_TOKEN);
        expect(
          (await app.request("/api/runs", { headers: READ_AUTH })).status,
        ).not.toBe(401);
        expect(metrics._counters().get("read_auth_rejections")?.size).toBe(0);
        expect(warn).not.toHaveBeenCalled();
      });

      it("logs the first rejection, then at most one line per interval with a suppressed count", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
        const { app, warn } = countingApp(READ_TOKEN);
        const reject = () =>
          app.request("/api/matrix", {
            headers: { Authorization: "Bearer wrong-guess" },
          });

        await reject();
        await reject();
        await reject();
        const rejected = () =>
          warn.mock.calls.filter(
            (call) => call[0] === "http.read-auth-rejected",
          );
        expect(rejected()).toHaveLength(1);
        expect(rejected()[0][1]).toEqual({
          reason: "mismatch",
          method: "GET",
          path: "/api/matrix",
          suppressed: 0,
        });

        // Still inside the interval: no new line.
        vi.setSystemTime(
          Date.parse("2026-12-01T00:00:00.000Z") +
            READ_AUTH_REJECT_LOG_INTERVAL_MS -
            1,
        );
        await reject();
        expect(rejected()).toHaveLength(1);

        // Interval elapsed: one line that reports the 3 rejections it skipped.
        vi.setSystemTime(
          Date.parse("2026-12-01T00:00:00.000Z") +
            READ_AUTH_REJECT_LOG_INTERVAL_MS,
        );
        await reject();
        expect(rejected()).toHaveLength(2);
        expect(rejected()[1][1]).toMatchObject({ suppressed: 3 });
      });

      it("never logs or counts the presented token, even one with control characters", async () => {
        const { app, warn, error, metrics } = countingApp(READ_TOKEN);
        const presented = ["guess\u0001with-control", "guess-plain-secret"];
        for (const token of presented) {
          await app.request("/api/runs", {
            headers: { Authorization: `Bearer ${token}` },
          });
        }
        const logged = rawStrings([warn.mock.calls, error.mock.calls]);
        const labels = rawStrings(
          [
            ...(metrics._counters().get("read_auth_rejections")?.values() ??
              []),
          ].map((s) => s.labels),
        );
        for (const token of presented) {
          for (const s of [...logged, ...labels]) {
            expect(s).not.toContain(token);
            expect(s).not.toContain(token.slice(0, 8));
          }
        }
        expect(warn).toHaveBeenCalled();
      });

      it("counts reads rejected because no token is configured", async () => {
        const { app, rejections } = countingApp(undefined);
        await app.request("/api/runs");
        await app.request("/metrics", { headers: READ_AUTH });
        expect(rejections("unconfigured")).toBe(2);
      });
    });

    it("a POST to the fleet trigger route with the READ token gets 401", async () => {
      const app = buildServer({
        pb: fakePb(true),
        logger,
        ruleCount: () => 1,
        loopAlive: () => true,
        schedulerJobCount: () => 1,
        fleetRuns: {
          summary: { get: async () => summaryBody },
          pb: fakePb(true),
          schedules: [],
          scheduler: { nextRunAt: () => null },
          workerStaleAfterMs: 180_000,
          logger,
          triggerToken: "test-trigger-token",
        },
        readToken: READ_TOKEN,
      });
      const withRead = await app.request("/api/runs/d6/trigger", {
        method: "POST",
        headers: { ...READ_AUTH, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(withRead.status).toBe(401);
      // Control: the trigger token gets past auth (404: no schedule wired).
      const withTrigger = await app.request("/api/runs/d6/trigger", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-trigger-token",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(withTrigger.status).toBe(404);
    });

    it("a configured read token never logs read-auth-unconfigured", async () => {
      const errors: string[] = [];
      const app = buildServer({
        pb: fakePb(true),
        logger: { ...logger, error: (msg: string) => errors.push(msg) },
        ruleCount: () => 1,
        loopAlive: () => true,
        schedulerJobCount: () => 1,
        readToken: READ_TOKEN,
      });
      expect((await app.request("/api/runs")).status).toBe(401);
      expect(errors).not.toContain("http.read-auth-unconfigured");
    });

    it.each(["", "   ", "\t\n"])(
      "a blank read token (%j) fails closed at construction",
      (blank) => {
        expect(() => readApp(blank)).toThrow(MissingAuthTokenError);
        expect(() => readApp(blank)).toThrow(/OPS_READ_TOKEN/);
        // The message names only what readBearerAuth accepts: it has no
        // `expectedToken` option and is not `bearerAuth`.
        expect(() => readApp(blank)).toThrow(/^readBearerAuth: /);
        expect(() => readApp(blank)).not.toThrow(/expectedToken/);
      },
    );

    it("a numeric read token is rejected at construction with a clear error", () => {
      expect(() =>
        buildServer({
          pb: fakePb(true),
          logger,
          ruleCount: () => 1,
          loopAlive: () => true,
          schedulerJobCount: () => 1,
          // @ts-expect-error — outside the declared type; must fail loud.
          readToken: 123,
        }),
      ).toThrow(/string or undefined, got \[object Number\]/);
    });

    it("a boxed String read token is rejected at construction", () => {
      expect(() =>
        buildServer({
          pb: fakePb(true),
          logger,
          ruleCount: () => 1,
          loopAlive: () => true,
          schedulerJobCount: () => 1,
          // @ts-expect-error — a boxed String is not a `string`.
          readToken: new String(READ_TOKEN),
        }),
      ).toThrow(/string or undefined, got \[object String\]/);
    });

    it("GET /health stays public", async () => {
      const res = await readApp(READ_TOKEN).request("/health");
      expect(res.status).toBe(200);
    });

    it("POST /api/compatibility stays on HMAC only (no bearer needed)", async () => {
      // With an environment configured, a validly signed `{}` gets past the
      // HMAC gate and fails schema validation: an exact 400, not 401, and
      // not a 5xx from a handler crash.
      vi.stubEnv("RAILWAY_ENVIRONMENT_ID", "env-test");
      const body = JSON.stringify({});
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = computeSignature(
        "test-shared-secret",
        canonicalPayload("POST", "/api/compatibility", timestamp, body),
      );
      const res = await readApp(READ_TOKEN).request("/api/compatibility", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Ops-Timestamp": timestamp,
          "X-Ops-Signature": `sha256=${signature}`,
        },
        body,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "Invalid compatibility publication",
      });
    });
  });

  it("buildServer throws synchronously when schedulerJobCount is not supplied", () => {
    // Fail-loud discipline: the previous behaviour treated a missing
    // `schedulerJobCount` as "OK by default" (jobCountOk = true), so an
    // orchestrator that forgot to wire the callback would silently report
    // /health: 200 with zero cron jobs. Production must always supply it;
    // surface the misconfiguration as a hard boot-time failure rather than
    // a quiet `loop: ok` lie.
    expect(() =>
      // @ts-expect-error — schedulerJobCount is now required; this call
      // must fail to compile AND fail at runtime so misconfigured boot
      // paths cannot reach a misleading /health response.
      buildServer({
        pb: fakePb(true),
        logger,
        ruleCount: () => 1,
        loopAlive: () => true,
      }),
    ).toThrow(/schedulerJobCount/);
  });
});

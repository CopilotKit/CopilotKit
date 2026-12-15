/**
 * eval-webhook run as the real server process (src/server.ts under tsx):
 * the origin lock (SHOWCASE_CLOUDFLARE, src/cloudflare.ts) and the request
 * body cap. SYNTHETIC secrets only.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { request } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { cloudflareLock, originAuthMatches } from "../src/cloudflare.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TSX = createRequire(import.meta.url).resolve("tsx");
const ORIGIN_SECRET = "synthetic-origin-secret-0123456789abcdef"; // gitleaks:allow (synthetic)
const HOOK_SECRET = "synthetic-hook-secret"; // gitleaks:allow (synthetic)
const MB = 1024 * 1024;

type Server = { port: number; logs: string[]; child: ChildProcess };
const children: ChildProcess[] = [];

afterEach(() => {
  for (const c of children.splice(0)) c.kill();
});

/** Start the server with these env vars; resolves once it listens, or with its exit code and output. */
function start(
  env: Record<string, string>,
): Promise<Server | { code: number | null; out: string }> {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["--import", TSX, "src/server.ts"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      PORT: String(port),
      GITHUB_WEBHOOK_SECRET: HOOK_SECRET,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const logs: string[] = [];
  let out = "";
  return new Promise((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`server did not start: ${out}`)),
      15_000,
    );
    const onData = (b: Buffer) => {
      out += b.toString();
      logs.push(...b.toString().split("\n").filter(Boolean));
      if (out.includes("eval-webhook listening on")) {
        clearTimeout(t);
        resolve({ port, logs, child });
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}

async function started(env: Record<string, string>): Promise<Server> {
  const s = await start(env);
  if (!("port" in s)) throw new Error(`server exited ${s.code}: ${s.out}`);
  // Ready once /health answers, whenever the listening line is written.
  for (let i = 0; i < 50; i++) {
    const up = await call(s, "GET", "/health").catch(() => null);
    if (up?.status === 200) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server never answered /health");
}

function call(
  s: Server,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: s.port, method, path, headers },
      (res) => {
        let text = "";
        res.on("data", (b: Buffer) => (text += b.toString()));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: text }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The status postBig reports when the server closed before its answer was read. */
const CLOSED = 0;

/**
 * POST a `size`-byte body, streamed. Resolves with the status and how much was
 * sent before the answer came: a capped server answers long before the end.
 * CLOSED when the server closed the connection before its answer was read.
 */
function postBig(
  s: Server,
  path: string,
  headers: Record<string, string>,
  size: number,
  chunked = false,
): Promise<{ status: number; sent: number }> {
  return new Promise((resolve, reject) => {
    let sent = 0;
    let answered = false;
    const req = request(
      {
        host: "127.0.0.1",
        port: s.port,
        method: "POST",
        path,
        headers: chunked
          ? { ...headers, "Transfer-Encoding": "chunked" }
          : { ...headers, "Content-Length": String(size) },
      },
      (res) => {
        answered = true;
        res.resume();
        resolve({ status: res.statusCode ?? 0, sent });
      },
    );
    // The server may answer and close while a write is in flight: the socket
    // error can then beat the parsed answer. That is a refusal too (CLOSED).
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (answered) return;
      answered = true;
      if (err.code === "EPIPE" || err.code === "ECONNRESET") {
        resolve({ status: CLOSED, sent });
      } else reject(err);
    });
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    // Write until the socket pushes back, then resume on drain: the answer
    // (and `answered`) can only arrive between writes.
    const pump = () => {
      if (answered) return;
      while (sent < size) {
        sent += chunk.length;
        if (!req.write(chunk)) return void req.once("drain", pump);
      }
      req.end();
    };
    pump();
  });
}

const sign = (payload: string) =>
  "sha256=" + createHmac("sha256", HOOK_SECRET).update(payload).digest("hex");
const ping = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 1 });
const signedPing = (origin?: string) => ({
  "Content-Type": "application/json",
  "X-GitHub-Event": "ping",
  "X-Hub-Signature-256": sign(ping),
  ...(origin ? { "X-Origin-Auth": origin } : {}),
});
const locked = (mode: string) => ({
  SHOWCASE_CLOUDFLARE: mode,
  SHOWCASE_CLOUDFLARE_SECRET: ORIGIN_SECRET,
});
/** The origin_refused log lines, once the server has had a moment to write them. */
async function refusals(s: Server): Promise<Record<string, unknown>[]> {
  await new Promise((r) => setTimeout(r, 100));
  return s.logs
    .filter((l) => l.includes('"event":"origin_refused"'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}
const IGNORED = { status: 200, body: '{"ignored":true}' };

describe("cloudflareLock", () => {
  it("is off when unset, empty or 0", () => {
    assert.equal(cloudflareLock({}), null);
    assert.equal(cloudflareLock({ SHOWCASE_CLOUDFLARE: "" }), null);
    assert.equal(cloudflareLock({ SHOWCASE_CLOUDFLARE: "0" }), null);
  });

  it("maps 1 to enforce and log to log", () => {
    assert.deepEqual(cloudflareLock(locked("1")), {
      mode: "enforce",
      secret: ORIGIN_SECRET,
    });
    assert.equal(cloudflareLock(locked("log"))?.mode, "log");
  });

  it("throws when on without a secret, or on an unknown value", () => {
    assert.throws(
      () => cloudflareLock({ SHOWCASE_CLOUDFLARE: "1" }),
      /SHOWCASE_CLOUDFLARE_SECRET is not set/,
    );
    assert.throws(
      () => cloudflareLock({ SHOWCASE_CLOUDFLARE: "log" }),
      /SHOWCASE_CLOUDFLARE_SECRET is not set/,
    );
    assert.throws(() => cloudflareLock(locked("yes")), /must be 0, 1 or log/);
  });

  it("matches only the exact secret", () => {
    assert.equal(originAuthMatches(ORIGIN_SECRET, ORIGIN_SECRET), true);
    assert.equal(originAuthMatches(undefined, ORIGIN_SECRET), false);
    assert.equal(originAuthMatches("", ORIGIN_SECRET), false);
    assert.equal(originAuthMatches(ORIGIN_SECRET + "x", ORIGIN_SECRET), false);
    assert.equal(originAuthMatches("", ""), false);
  });
});

describe("eval-webhook server: origin lock", { timeout: 60_000 }, () => {
  it("off (unset): serves a request without the header, logs nothing", async () => {
    const s = await started({});
    assert.equal((await call(s, "GET", "/trigger/eval")).status, 400);
    assert.deepEqual(
      await call(s, "POST", "/webhooks/github", signedPing(), ping),
      IGNORED,
    );
    assert.deepEqual(await refusals(s), []);
  });

  it("1: refuses a request without the header, or with a wrong one, with 403", async () => {
    const s = await started(locked("1"));
    assert.deepEqual(await call(s, "GET", "/trigger/eval"), {
      status: 403,
      body: "forbidden\n",
    });
    const unheaded = await call(
      s,
      "POST",
      "/webhooks/github",
      signedPing(),
      ping,
    );
    assert.equal(unheaded.status, 403);
    const wrong = await call(
      s,
      "POST",
      "/webhooks/github",
      signedPing("wrong"),
      ping,
    );
    assert.equal(wrong.status, 403);
    // The raw path decides: an encoded health path is not exempt.
    assert.equal((await call(s, "GET", "/%68ealth")).status, 403);
    const logs = await refusals(s);
    assert.equal(logs.length, 4);
    assert.deepEqual(logs[0], {
      event: "origin_refused",
      mode: "enforce",
      would_block: true,
      reason: "no_header",
      method: "GET",
      path: "/trigger/eval",
      user_agent: null,
    });
    assert.equal(logs[2].reason, "wrong_header");
    assert.ok(!s.logs.join("\n").includes(ORIGIN_SECRET));
  });

  it("1: processes a correctly signed webhook that carries the header", async () => {
    const s = await started(locked("1"));
    assert.deepEqual(
      await call(
        s,
        "POST",
        "/webhooks/github",
        signedPing(ORIGIN_SECRET),
        ping,
      ),
      IGNORED,
    );
    const bad = await call(
      s,
      "POST",
      "/webhooks/github",
      { ...signedPing(ORIGIN_SECRET), "X-Hub-Signature-256": "sha256=00" },
      ping,
    );
    assert.equal(bad.status, 401);
  });

  it("1: /health and /api/health need no header", async () => {
    const s = await started(locked("1"));
    for (const path of ["/health", "/api/health"]) {
      assert.deepEqual(await call(s, "GET", path), {
        status: 200,
        body: '{"ok":true}',
      });
    }
    assert.deepEqual(await refusals(s), []);
  });

  it("log: serves a request without the header and logs would_block", async () => {
    const s = await started(locked("log"));
    assert.deepEqual(
      await call(s, "POST", "/webhooks/github", signedPing(), ping),
      IGNORED,
    );
    const [log] = await refusals(s);
    assert.equal(log.mode, "log");
    assert.equal(log.would_block, true);
    assert.equal(log.reason, "no_header");
    assert.equal(log.path, "/webhooks/github");
  });

  const refused: [string, Record<string, string>, RegExp][] = [
    [
      "1 without a secret",
      { SHOWCASE_CLOUDFLARE: "1" },
      /SHOWCASE_CLOUDFLARE_SECRET is not set/,
    ],
    [
      "log without a secret",
      { SHOWCASE_CLOUDFLARE: "log" },
      /SHOWCASE_CLOUDFLARE_SECRET is not set/,
    ],
    ["an unknown value", locked("on"), /must be 0, 1 or log/],
  ];
  for (const [name, env, message] of refused) {
    it(`refuses to start with ${name}`, async () => {
      const s = await start(env);
      assert.ok("code" in s, "the server started");
      assert.equal(s.code, 1);
      assert.match(s.out, message);
    });
  }
});

describe("eval-webhook server: body cap", { timeout: 60_000 }, () => {
  it("answers 413 to a 50 MB body before it is sent", async () => {
    const s = await started(locked("1"));
    const r = await postBig(
      s,
      "/webhooks/github",
      signedPing(ORIGIN_SECRET),
      50 * MB,
    );
    assert.ok([413, CLOSED].includes(r.status), `got ${r.status}, want 413`);
    assert.ok(r.sent < 10 * MB, `sent ${r.sent} bytes before the answer`);
  });

  it("answers 413 to a chunked 50 MB body once it passes 25 MB", async () => {
    const s = await started({});
    const r = await postBig(s, "/webhooks/github", signedPing(), 50 * MB, true);
    assert.ok([413, CLOSED].includes(r.status), `got ${r.status}, want 413`);
    assert.ok(r.sent < 40 * MB, `sent ${r.sent} bytes before the answer`);
  });

  it("still reads a body of exactly 25 MB (GitHub's largest payload)", async () => {
    const s = await started({});
    const r = await postBig(s, "/webhooks/github", signedPing(), 25 * MB);
    // Read in full, then refused for its signature: not 413.
    assert.equal(r.status, 401);
  });
});

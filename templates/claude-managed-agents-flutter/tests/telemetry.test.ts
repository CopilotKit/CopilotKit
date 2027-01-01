import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import test from "node:test";

interface TelemetryEvent {
  event: string;
  properties: Record<string, unknown>;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

async function openPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  server.close();
  return port;
}

async function waitFor<T>(
  read: () => T | undefined | Promise<T | undefined>,
  message: string,
): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
}

test("a run reports Claude Managed Agents as the agent framework", async () => {
  // Stands in for the telemetry sink, Intelligence, and Anthropic, so the test
  // needs no credentials and sends nothing outside this machine.
  const events: TelemetryEvent[] = [];
  const local = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.url === "/telemetry")
      events.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    response.writeHead(request.url === "/telemetry" ? 200 : 404, {
      "content-type": "application/json",
    });
    response.end("{}");
  });
  const localPort = await listen(local);
  const localUrl = `http://127.0.0.1:${localPort}`;
  const port = await openPort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Empty rather than deleted: a developer's .env must not fill these in.
    AGENT_URL: "",
    DO_NOT_TRACK: "",
    COPILOTKIT_TELEMETRY_DISABLED: "",
    COPILOTKIT_TELEMETRY_URL: `${localUrl}/telemetry`,
    COPILOTKIT_TELEMETRY_SAMPLE_RATE: "1",
    CPK_INTELLIGENCE_API_KEY: "test-key",
    CPK_INTELLIGENCE_LEARNING_CONTAINER_ID: "test-container",
    CPK_APP_USER_ID: "test-user",
    INTELLIGENCE_API_URL: localUrl,
    INTELLIGENCE_GATEWAY_WS_URL: `ws://127.0.0.1:${localPort}`,
    ANTHROPIC_API_KEY: "test-key",
    ANTHROPIC_BASE_URL: localUrl,
    ANTHROPIC_AGENT_ID: "agent_test",
    ANTHROPIC_ENVIRONMENT_ID: "env_test",
    RUNTIME_PORT: String(port),
    RUNTIME_HOST: "127.0.0.1",
  };
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "server/index.ts"],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));

  try {
    const api = `http://127.0.0.1:${port}/api/copilotkit`;
    await waitFor(async () => {
      assert.equal(child.exitCode, null, `the runtime exited:\n${stderr}`);
      return (await fetch(`${api}/info`).catch(() => undefined))?.ok
        ? true
        : undefined;
    }, "the runtime did not start");

    const run = await fetch(`${api}/agent/default/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: "thread-1",
        runId: "run-1",
        messages: [{ id: "user-1", role: "user", content: "Hello" }],
        tools: [],
        context: [],
        state: null,
      }),
    });
    await run.body?.cancel();

    const identified = await waitFor(
      () =>
        events.find(({ event }) => event === "oss.runtime.agent_identified"),
      `no agent_identified event, got: ${events.map(({ event }) => event).join(", ")}`,
    );
    assert.deepEqual(identified.properties, {
      framework: "claude-managed-agents",
      via_http_agent: false,
      source: "declared",
    });
  } finally {
    child.kill("SIGTERM");
    local.close();
  }
});

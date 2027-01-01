import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

interface TelemetryEvent {
  event: string;
  properties: Record<string, unknown>;
}

// Runs in a child process: the runtime reads the telemetry URL on import, and
// `server-only` resolves outside Next.js only with the react-server condition.
const sendRun = `
  import { POST } from "./app/api/copilotkit/[[...slug]]/route.ts";
  const response = await POST(
    new Request("http://localhost/api/copilotkit/agent/default/run", {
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
    }),
  );
  await response.body?.cancel();
`;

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
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  const address = local.address();
  assert(address && typeof address !== "string");
  const host = `127.0.0.1:${address.port}`;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_URL: "",
    DO_NOT_TRACK: "",
    COPILOTKIT_TELEMETRY_DISABLED: "",
    COPILOTKIT_TELEMETRY_URL: `http://${host}/telemetry`,
    COPILOTKIT_TELEMETRY_SAMPLE_RATE: "1",
    CPK_INTELLIGENCE_API_KEY: "test-key",
    CPK_INTELLIGENCE_LEARNING_CONTAINER_ID: "test-container",
    CPK_APP_USER_ID: "test-user",
    INTELLIGENCE_API_URL: `http://${host}`,
    INTELLIGENCE_GATEWAY_WS_URL: `ws://${host}`,
    ANTHROPIC_API_KEY: "test-key",
    ANTHROPIC_BASE_URL: `http://${host}`,
    ANTHROPIC_AGENT_ID: "agent_test",
    ANTHROPIC_ENVIRONMENT_ID: "env_test",
  };
  const child = spawn(
    process.execPath,
    [
      "--conditions=react-server",
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      sendRun,
    ],
    { env, stdio: ["ignore", "ignore", "pipe"], timeout: 30_000 },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));

  try {
    // The process exits once its pending telemetry requests have settled.
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr);
    const identified = events.find(
      ({ event }) => event === "oss.runtime.agent_identified",
    );
    assert.deepEqual(identified?.properties, {
      framework: "claude-managed-agents",
      via_http_agent: false,
      source: "declared",
    });
  } finally {
    child.kill("SIGTERM");
    local.close();
  }
});

import { it, expect } from "vitest";
import {
  observePublicTransport,
  publicProbeUrl,
  publicSurface,
} from "./public-buttons.js";
const start =
  'data: {"type":"RUN_STARTED","runId":"run","threadId":"thread"}\n\n';
const finish =
  'data: {"type":"RUN_FINISHED","runId":"run","threadId":"thread"}\n\n';

async function observeResponse(
  body: string,
  { duplicate = false, restPath = "" } = {},
) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const frame = {};
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) =>
      listeners.set(name, callback),
  };
  const observe = observePublicTransport(page as never, () => frame as never);
  const input = {
    runId: "run",
    threadId: "thread",
    messages: [{ id: "user", role: "user", content: "prompt" }],
  };
  const payload = restPath ? input : { method: "agent/run", body: input };
  const request = {
    url: () => `https://demo.test/api/copilotkit${restPath}`,
    method: () => "POST",
    postData: () => JSON.stringify(payload),
    frame: () => frame,
    postDataJSON: () => payload,
  };
  listeners.get("request")!(request);
  if (duplicate) listeners.get("request")!(request);
  listeners.get("response")!({
    request: () => request,
    ok: () => true,
    body: async () => Buffer.from(body),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return observe();
}

it.each([
  ["truncated terminal", start + finish.trimEnd()],
  ["later run start", start + finish + start],
  ["missing completion", start],
  [
    "error followed by completion",
    start + 'data: {"type":"RUN_ERROR"}\n\n' + finish,
  ],
  ["wrong thread", start + finish.replace('"thread"', '"another"')],
  ["wrong request", start.replace('"run"', '"another"') + finish],
  [
    "unrelated server IDs",
    start.replace('"run"', '"one"') + finish.replace('"run"', '"two"'),
  ],
  ["duplicate completion", start + finish + finish],
])("rejects %s", async (_, body) => {
  const observation = await observeResponse(body);
  expect(observation.error).toBeDefined();
  expect(observation.runsFinished).toBe(0);
});

it.each(["run", "server"])(
  "accepts a server-assigned terminal ID after a %s start on the same stream and thread",
  async (startId) => {
    const observation = await observeResponse(
      start.replace('"run"', JSON.stringify(startId)) +
        finish.replace('"run"', '"server"'),
    );
    expect(observation.error).toBeUndefined();
    expect(observation.runsFinished).toBe(1);
    expect(observation.terminal).toEqual({
      messageId: "user",
      threadId: "thread",
      runId: "server",
    });
  },
);

it("observes a plain RunAgentInput on the REST run route", async () => {
  const restPath = "/agent/frontend_tools/run?version=2";
  const result = await observeResponse(start + finish, { restPath });
  expect(result.userMessages).toEqual([{ id: "user", content: "prompt" }]);
  expect(result.runsFinished).toBe(1);
  expect(result.terminal?.messageId).toBe("user");
  expect((await observeResponse(start, { restPath })).error).toBeDefined();
});

it.each([
  "/agent/frontend_tools/connect",
  "/agent/frontend_tools/run/stop",
  "/session?path=/agent/frontend_tools/run",
])("ignores non-run POSTs to %s", async (restPath) => {
  const result = await observeResponse(start + finish, { restPath });
  expect(result.userMessages).toEqual([]);
  expect(result.running.runStartCount).toBe(0);
  expect(result.error).toBeUndefined();
});

it.each(["", "/agent/frontend_tools/run"])(
  "rejects a second dispatch with a reused user message ID on %s",
  async (restPath) => {
    expect(
      (await observeResponse(start + finish, { duplicate: true, restPath }))
        .error,
    ).toBeDefined();
  },
);

it.each(["production", "staging"])(
  "selects the %s shell without an override",
  (environment) => {
    const demo = `https://showcase-omnara-${environment}.up.railway.app/demos/frontend-tools`;
    const domain = environment === "staging" ? "showcase.staging" : "showcase";
    expect(publicProbeUrl(demo, "react", "omnara")).toBe(
      `https://${domain}.copilotkit.ai/react/omnara/frontend-tools/preview`,
    );
  },
);

it("checks the exact preview iframe and does not fall back to a local demo", async () => {
  const demo = "http://localhost:3100/demos/frontend-tools";
  const url = publicProbeUrl(demo, "react", "mastra", "http://localhost:3000/");
  expect(url).toBe("http://localhost:3000/react/mastra/frontend-tools/preview");
  expect(publicProbeUrl(demo, "react", "mastra")).toBe(demo);
  const page = {
    url: () => url,
    locator: () => ({
      waitFor: async () => {},
      elementHandle: async () => ({
        contentFrame: async () => ({ url: () => demo + "?override=1" }),
      }),
    }),
  };
  await expect(publicSurface(page as never, url, demo)).rejects.toThrow(
    /iframe/,
  );
});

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

async function observeResponse(body: string, duplicate = false) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const frame = {};
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) =>
      listeners.set(name, callback),
  };
  const observe = observePublicTransport(page as never, () => frame as never);
  const request = {
    method: () => "POST",
    postData: () => '{"method":"agent/run"}',
    frame: () => frame,
    postDataJSON: () => ({
      method: "agent/run",
      body: {
        runId: "run",
        threadId: "thread",
        messages: [{ id: "user", role: "user", content: "prompt" }],
      },
    }),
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
  ["duplicate completion", start + finish + finish],
])("rejects %s", async (_, body) => {
  const observation = await observeResponse(body);
  expect(observation.error).toBeDefined();
  expect(observation.runsFinished).toBe(0);
});

it("accepts a server-assigned terminal ID on the same request and thread", async () => {
  const observation = await observeResponse(
    start + finish.replace('"run"', '"server"'),
  );
  expect(observation.error).toBeUndefined();
  expect(observation.runsFinished).toBe(1);
  expect(observation.terminal).toEqual({
    messageId: "user",
    threadId: "thread",
    runId: "server",
  });
});

it("rejects a second dispatch even with a reused user message ID", async () => {
  expect((await observeResponse(start + finish, true)).error).toBeDefined();
});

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

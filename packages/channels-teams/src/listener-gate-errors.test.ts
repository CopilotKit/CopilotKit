import { describe, it, expect, vi, afterEach } from "vitest";
import { inspect } from "node:util";
import type { AddressInfo } from "node:net";

const gate = vi.hoisted(() => ({
  authenticate: vi.fn(),
  admitActivity: vi.fn(),
}));
vi.mock("./inbound-auth.js", () => ({ createInboundGate: () => gate }));

import { createTeamsServer } from "./listener.js";
import { createTeamsFetchHandler } from "./fetch-handler.js";

/** Mimics a Node 24 ZodError: inspecting it throws, and it carries headers. */
function hostileError(): Error {
  const err = new Error("bad activity") as Error & Record<PropertyKey, unknown>;
  err.name = "ZodError";
  err.headers = { authorization: "Bearer secret-token" };
  err[Symbol.for("nodejs.util.inspect.custom")] = () => {
    throw new Error("inspect exploded");
  };
  return err;
}

const AUTH = { clientId: "app", clientSecret: "s", tenantId: "t" };

async function post(port: number) {
  return fetch(`http://127.0.0.1:${port}/api/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "message", text: "hi" }),
  });
}

describe("createTeamsServer gate failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    gate.authenticate.mockReset();
    gate.admitActivity.mockReset();
  });

  async function listen(adapter: unknown) {
    const server = createTeamsServer({
      adapter: adapter as never,
      port: 0,
      authConfig: AUTH as never,
      onTurnContext: async () => {},
    });
    const http = await server.start();
    return { server, port: (http.address() as AddressInfo).port };
  }

  it("answers 500 when the authenticate gate rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    gate.authenticate.mockRejectedValue(new Error("jwks down"));
    const { server, port } = await listen({ process: vi.fn() });
    const res = await post(port);
    expect(res.status).toBe(500);
    await server.stop();
  });

  it("answers 500 when the admitActivity gate rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    gate.authenticate.mockResolvedValue({ ok: true });
    gate.admitActivity.mockRejectedValue(hostileError());
    const { server, port } = await listen({ process: vi.fn() });
    const res = await post(port);
    expect(res.status).toBe(500);
    await server.stop();
  });

  it("answers 500 when process throws an object that cannot be inspected", async () => {
    vi.spyOn(console, "error").mockImplementation((...args) => {
      // Real console.error inspects its arguments.
      args.forEach((a) => typeof a === "object" && inspect(a));
    });
    gate.authenticate.mockResolvedValue({ ok: true });
    gate.admitActivity.mockResolvedValue({ ok: true });
    const { server, port } = await listen({
      process: vi.fn().mockRejectedValue(hostileError()),
    });
    const res = await post(port);
    expect(res.status).toBe(500);
    await server.stop();
  });
});

describe("createTeamsFetchHandler hostile errors", () => {
  it("answers 500 when process throws an object that cannot be inspected", async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      logged.push(args);
      args.forEach((a) => typeof a === "object" && inspect(a));
    });
    const handler = createTeamsFetchHandler({
      adapter: { process: vi.fn().mockRejectedValue(hostileError()) } as never,
      onTurnContext: async () => {},
    });
    const res = await handler(
      new Request("http://x/api/messages", {
        method: "POST",
        body: JSON.stringify({ type: "message" }),
      }),
    );
    expect(res.status).toBe(500);
    expect(JSON.stringify(logged)).not.toContain("secret-token");
    vi.restoreAllMocks();
  });
});

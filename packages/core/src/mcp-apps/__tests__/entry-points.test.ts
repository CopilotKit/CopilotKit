import { expect, it, vi } from "vitest";

const bridgeLoaded = vi.hoisted(() => vi.fn());

vi.mock("@modelcontextprotocol/ext-apps/app-bridge", async (importOriginal) => {
  bridgeLoaded();
  return importOriginal();
});

it("loads the MCP bridge only when the session entry is imported", async () => {
  await import("../../index");
  const activity = await import("../activity");
  expect(activity.MCPAppsActivityType).toBe("mcp-apps");
  expect(bridgeLoaded).not.toHaveBeenCalled();

  const session = await import("../index");
  expect(session.bindMcpApp).toBeTypeOf("function");
  expect(bridgeLoaded).toHaveBeenCalledOnce();
});

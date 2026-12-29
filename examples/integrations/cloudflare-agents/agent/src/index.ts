/**
 * The Worker's entry point.
 *
 * The Next.js app posts every run to /agents/assistant with a plain
 * `HttpAgent`. `toThreadRequest` moves the thread id from the request body
 * into the path, and the Agents SDK's `routeAgentRequest` hands
 * /agents/assistant/<thread id> to that thread's Durable Object, which streams
 * the run back as server-sent events.
 */
import { routeAgentRequest } from "agents";
import { toThreadRequest } from "@ag-ui/cloudflare-agents";
import type { Env } from "./agent";

export { Assistant } from "./agent";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ status: "ok" });
    }
    // Every run spends your model key. With AGENT_TOKEN set (as it is once
    // deployed, see the README), only callers that send it as a bearer token
    // get through; the Next.js app does (src/agent.ts).
    if (env.AGENT_TOKEN && !hasToken(request, env.AGENT_TOKEN)) {
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer" },
      });
    }
    return (
      (await routeAgentRequest(await toThreadRequest(request), env)) ??
      new Response("Not found", { status: 404 })
    );
  },
} satisfies ExportedHandler<Env>;

/** Whether the request carries `Authorization: Bearer <token>`, compared in constant time. */
function hasToken(request: Request, token: string): boolean {
  const encoder = new TextEncoder();
  const sent = encoder.encode(request.headers.get("Authorization") ?? "");
  const expected = encoder.encode(`Bearer ${token}`);
  return (
    sent.byteLength === expected.byteLength &&
    crypto.subtle.timingSafeEqual(sent, expected)
  );
}

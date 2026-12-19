import type { Frame, Page, Request } from "playwright";
import type { PublicObservation } from "./conversation-runner.js";
import { parseSseEvents } from "./sse-interceptor.js";

// Local integration-only jobs have no shell. They exercise the same buttons
// directly and record the surface separately. Never retry a failed preview.
export function publicProbeUrl(
  demoUrl: string,
  frontend: string,
  slug: string,
  shell?: string,
): string {
  const demo = new URL(demoUrl);
  if (!shell && ["localhost", "127.0.0.1", "[::1]"].includes(demo.hostname))
    return demoUrl;
  const base =
    shell ||
    (demo.hostname.includes("staging")
      ? "https://showcase.staging.copilotkit.ai"
      : "https://showcase.copilotkit.ai");
  const feature = demo.pathname.split("/").filter(Boolean).at(-1);
  return new URL(`/${frontend}/${slug}/${feature}/preview`, base).href;
}

export async function publicSurface(
  page: Page,
  url: string,
  demoUrl: string,
  timeout = 15000,
) {
  if (page.url() !== url) throw new Error("unexpected public navigation");
  if (url === demoUrl) return page.mainFrame();
  const iframe = page.locator("iframe");
  await iframe.waitFor({ state: "visible", timeout });
  const frame = await (await iframe.elementHandle())?.contentFrame();
  if (!frame || frame.url() !== demoUrl)
    throw new Error("unexpected public preview iframe");
  return frame;
}

/** Observe the normal transport; no route handler, fetch wrapper or browser mutation. */
export function observePublicTransport(
  page: Page,
  targetFrame: () => Frame | undefined,
): () => PublicObservation {
  const messages = new Map<string, string>();
  const requests = new Map<
    Request,
    { runId: string; threadId: string; messageId: string }
  >();
  let terminalIdentity: PublicObservation["terminal"];
  let active = 0;
  let starts = 0;
  let finished = 0;
  let error: string | undefined;
  const fail = () => {
    error ??= "public pill transport or page error";
  };
  // An uncaught error in either the preview shell or the demo breaks the
  // public experience. Only the demo frame can supply dispatch evidence.
  page.on("pageerror", fail);
  page.on("request", (request) => {
    if (request.method() !== "POST" || !targetFrame()) return;
    try {
      if (request.frame() !== targetFrame()) return;
      // REST posts RunAgentInput directly. Single-endpoint runtimes wrap it.
      const rest = /\/agent\/[^/]+\/run\/?$/.test(
        new URL(request.url()).pathname,
      );
      if (!rest && !request.postData()?.includes("agent/run")) return;
      const input = request.postDataJSON();
      if (!rest && input?.method !== "agent/run") return;
      const body = rest ? input : input.body;
      if (
        !body ||
        !Array.isArray(body.messages) ||
        typeof body.runId !== "string" ||
        !body.runId ||
        typeof body.threadId !== "string" ||
        !body.threadId
      ) {
        fail();
        return;
      }
      // A tool-result continuation repeats history. Only a trailing user
      // message is a new dispatch, and the same dispatch cannot be retried.
      const last = body.messages.at(-1);
      if (last?.role === "user" && messages.has(last.id)) return fail();
      const seen = new Set<string>();
      for (const message of body.messages) {
        if (message.role !== "user") continue;
        if (
          typeof message.id !== "string" ||
          !message.id ||
          seen.has(message.id) ||
          (!messages.has(message.id) && message !== last) ||
          typeof message.content !== "string"
        ) {
          fail();
          return;
        }
        if (
          messages.has(message.id) &&
          messages.get(message.id) !== message.content
        ) {
          fail();
          return;
        }
        seen.add(message.id);
        messages.set(message.id, message.content);
      }
      const user = body.messages
        .filter((message: { role: string }) => message.role === "user")
        .at(-1);
      if (!user?.id) {
        fail();
        return;
      }
      requests.set(request, {
        runId: body.runId,
        threadId: body.threadId,
        messageId: user.id,
      });
      active++;
      starts++;
    } catch {
      fail();
    }
  });
  page.on("requestfailed", (request) => {
    if (requests.has(request)) fail();
  });
  page.on("response", (response) => {
    const request = response.request();
    const identity = requests.get(request);
    if (!identity) return;
    // Playwright does not await event listeners. The pending request keeps
    // completion closed until this body finishes; every error is latched for
    // the runner to reject, so a late or failed read cannot grant action credit.
    void (async () => {
      try {
        if (!response.ok()) throw new Error("HTTP error");
        const body = (await response.body()).toString("utf8");
        if (!body.replace(/\r\n/g, "\n").endsWith("\n\n"))
          throw new Error("incomplete SSE frame");
        const events = parseSseEvents(body);
        const terminals = events.filter(
          (event) =>
            event.kind === "json" && event.payload.type === "RUN_FINISHED",
        );
        if (
          events.some(
            (event) =>
              event.kind === "non-json" || event.payload.type === "RUN_ERROR",
          ) ||
          terminals.length !== 1
        )
          throw new Error("missing or errored terminal");
        const lifecycle = events.filter(
          (event) =>
            event.kind === "json" &&
            ["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"].includes(
              String(event.payload.type),
            ),
        );
        if (lifecycle.at(-1) !== terminals[0])
          throw new Error("run lifecycle did not end at terminal");
        // Agents may assign an ID at start or at completion. On this request's
        // response stream, a server-assigned start ID must persist to the end.
        const start = lifecycle[0];
        const terminal = terminals[0]!;
        if (
          terminal.kind !== "json" ||
          lifecycle.length !== 2 ||
          start?.kind !== "json" ||
          start.payload.type !== "RUN_STARTED" ||
          (start.payload.runId !== identity.runId &&
            start.payload.runId !== terminal.payload.runId) ||
          start.payload.threadId !== identity.threadId ||
          typeof terminal.payload.runId !== "string" ||
          !terminal.payload.runId ||
          terminal.payload.threadId !== identity.threadId
        )
          throw new Error("terminal identity mismatch");
        terminalIdentity = { ...identity, runId: terminal.payload.runId };
        finished++;
        active--;
      } catch {
        fail();
      }
    })();
  });
  return () => ({
    userMessages: [...messages].map(([id, content]) => ({ id, content })),
    runsFinished: finished,
    terminal: terminalIdentity,
    running: {
      attrPresent: true,
      runningNow: active > 0,
      sawRunningTrue: starts > 0,
      runStartCount: starts,
      lastStoppedAtMs: 0,
    },
    ...(error ? { error } : {}),
  });
}

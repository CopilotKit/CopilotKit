const { createServer } = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.SDK_CHECKOUT ?? path.resolve(__dirname, "../../..");
const { createRequire } = require("node:module");
const requireFromCore = createRequire(
  path.join(root, "packages/core/package.json"),
);
const { WebSocketServer } = requireFromCore("ws");
const proof = {
  platform: "Expo Go 56.0.4, iPhone 17 Simulator, iOS 27.2",
  joins: [],
  stages: [],
  http: [],
};
const port = 15194;
let live,
  requests = 0;
function save() {
  if (!process.env.HISTORY_REPORT) return;
  fs.writeFileSync(process.env.HISTORY_REPORT, JSON.stringify(proof, null, 2));
}
const server = createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://127.0.0.1:" + port);
    let raw = "";
    for await (const part of req) raw += part;
    const input = raw ? JSON.parse(raw) : {};
    const send = (status, data) => {
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(data));
    };
    if (u.pathname === "/reset" && req.method === "POST") {
      requests = 0;
      proof.joins = [];
      proof.stages = [];
      proof.http = [];
      live = undefined;
      save();
      return send(200, {});
    }
    if (u.pathname === "/proof") {
      proof.stages.push(input);
      save();
      if (input.stage === "page") setTimeout(() => live?.(), 300);
      return send(200, {});
    }
    if (u.pathname === "/info") {
      return send(200, {
        version: "1.0",
        agents: { default: { description: "Assistant", capabilities: {} } },
        mode: "intelligence",
        intelligence: { wsUrl: "ws://127.0.0.1:" + port + "/client" },
      });
    }
    if (u.pathname === "/agent/default/connect") {
      requests++;
      const thread = input.threadId ?? input.thread_id ?? "native-thread";
      proof.http.push({ path: "connect", thread, number: requests });
      save();
      if (requests === 2) return send(503, { error: "Temporary page failure" });
      return send(200, {
        threadId: thread,
        runId: null,
        joinToken: "synthetic-fixture",
        realtime: {
          clientUrl: "ws://127.0.0.1:" + port + "/client",
          topic: "thread:" + thread,
        },
        ...(thread === "native-next" ? {} : { runHistoryVersion: 1 }),
      });
    }
    proof.http.push({ path: u.pathname, status: 404 });
    save();
    return send(404, {});
  } catch {
    res.writeHead(500).end();
  }
});
const ws = new WebSocketServer({ server });
ws.on("connection", (sock) => {
  sock.on("message", (raw) => {
    const [j, r, t, e, p] = JSON.parse(raw);
    const push = (name, obj, ref = null) =>
      sock.readyState === 1 &&
      sock.send(JSON.stringify([j, ref, t, name, obj]));
    if (e !== "phx_join") {
      push("phx_reply", { status: "ok", response: {} }, r);
      return;
    }
    const before = p.run_history?.before,
      legacy = !p.run_history;
    proof.joins.push({
      topic: t,
      mode: before ? "before" : legacy ? "full" : "latest",
    });
    save();
    push("phx_reply", { status: "ok", response: {} }, r);
    const id = before ? "earlier" : legacy ? "legacy" : "newest";
    const content = {
      earlier: "An earlier turn",
      newest: "The newest turn",
      legacy: "Complete history from the previous server",
    };
    setTimeout(
      () => {
        push("ag_ui_event", {
          type: "MESSAGES_SNAPSHOT",
          ...(!legacy && { metadata: { cpki_run_history_page: "replace" } }),
          messages: [{ id, role: "assistant", content: content[id] }],
        });
        push("replay_complete", {
          latestEventId: id,
          ...(legacy
            ? {}
            : {
                runHistory: {
                  version: 1,
                  olderCursor: before ? null : "prior",
                  newerCursor: before ? "prior" : "recent",
                  watermark: null,
                  hasNewer: false,
                },
              }),
        });
        if (before || legacy) push("stream_idle", {});
        else
          live = () => {
            push("ag_ui_event", {
              type: "TEXT_MESSAGE_START",
              messageId: "live",
              role: "assistant",
            });
            push("ag_ui_event", {
              type: "TEXT_MESSAGE_CONTENT",
              messageId: "live",
              delta: "The live reply",
            });
            push("ag_ui_event", {
              type: "TEXT_MESSAGE_END",
              messageId: "live",
            });
          };
      },
      before ? 350 : 25,
    );
  });
});
server.listen(port, "127.0.0.1", () =>
  console.log("Synthetic native peer ready"),
);

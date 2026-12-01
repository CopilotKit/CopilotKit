import { createRequire } from "node:module";
import { createServer } from "node:http";
import { join, resolve, dirname } from "node:path";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const sdk = resolve(here, "../..");
const require = createRequire(join(sdk, "packages/react-core/package.json"));
const { chromium } = require("playwright"),
  { build } = require("esbuild");
const browser = await chromium.launch();
const records = [];
try {
  for (const framework of (process.env.FRAMEWORKS ?? "angular,vue").split(
    ",",
  )) {
    const result = await build({
      entryPoints: [
        join(sdk, "packages", framework, "browser/run-history.fixture.ts"),
      ],
      outfile: "app.js",
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
      define: { "process.env.NODE_ENV": '"production"', ngDevMode: "false" },
      loader: { ".ttf": "dataurl", ".woff": "dataurl", ".woff2": "dataurl" },
      logLevel: "silent",
    });
    const bundle = result.outputFiles.find((f) =>
      f.path.endsWith(".js"),
    ).contents;
    const server = createServer((req, res) => {
      if (req.url === "/app.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(bundle);
      } else {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          '<!doctype html><button id="close-view">Close view</button><div id="root"><saved-thread></saved-thread></div><script src="/app.js"></script>',
        );
      }
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const origin = "http://127.0.0.1:" + server.address().port;
    try {
      for (const legacy of [false, true]) {
        const page = await browser.newPage();
        page.setDefaultTimeout(5000);
        page.on("crash", () => console.log("CRASH", framework));
        const joins = [],
          errors = [];
        let count = 0,
          olderRelease,
          sendLive;
        let releaseSwitchedThread;
        const switchPending = new Promise((resolve) => {
          releaseSwitchedThread = resolve;
        });
        page.on("pageerror", (e) => {
          errors.push(e.message);
          console.log("pageerror", e.message);
        });
        await page.route("**/info", (r) =>
          r.fulfill({
            json: {
              version: "1.0.0",
              agents: {
                default: { description: "Assistant", capabilities: {} },
              },
              mode: "intelligence",
              intelligence: {
                wsUrl: origin.replace("http:", "ws:") + "/client",
              },
            },
          }),
        );
        await page.route("**/agent/default/connect", async (r) => {
          count++;
          const { threadId } = r.request().postDataJSON();
          if (!legacy && count === 2)
            return r.fulfill({ status: 503, body: "test failure" });
          if (threadId === "second-history-thread") await switchPending;
          return r.fulfill({
            json: {
              threadId,
              runId: null,
              joinToken: "test",
              realtime: {
                clientUrl: origin.replace("http:", "ws:") + "/client",
                topic: "thread:" + threadId,
              },
              ...(legacy ? {} : { runHistoryVersion: 1 }),
            },
          });
        });
        await page.routeWebSocket("**/client/websocket**", (s) =>
          s.onMessage((raw) => {
            const [j, r, t, e, p] = JSON.parse(raw);
            const send = (name, data, ref = null) =>
              s.send(JSON.stringify([j, ref, t, name, data]));
            send("phx_reply", { status: "ok", response: {} }, r);
            if (e !== "phx_join") return;
            const before = p.run_history?.before;
            joins.push(before ? "before" : p.run_history ? "latest" : "full");
            const id =
              t === "thread:second-history-thread"
                ? "second-thread-row"
                : before
                  ? "earlier"
                  : "newest";
            const release = () => {
              send("ag_ui_event", {
                type: "MESSAGES_SNAPSHOT",
                metadata: legacy ? {} : { cpki_run_history_page: "replace" },
                messages: [{ id, role: "assistant", content: id }],
              });
              send("replay_complete", {
                latestEventId: id,
                ...(legacy
                  ? {}
                  : {
                      runHistory: {
                        version: 1,
                        olderCursor: before ? null : "old",
                        newerCursor: "new",
                        watermark: null,
                        hasNewer: false,
                      },
                    }),
              });
              if (before || legacy) send("stream_idle", {});
            };
            if (before) olderRelease = release;
            else {
              release();
              sendLive = () => {
                send("ag_ui_event", {
                  type: "TEXT_MESSAGE_START",
                  messageId: "live",
                  role: "assistant",
                });
                send("ag_ui_event", {
                  type: "TEXT_MESSAGE_CONTENT",
                  messageId: "live",
                  delta: "live",
                });
                send("ag_ui_event", {
                  type: "TEXT_MESSAGE_END",
                  messageId: "live",
                });
              };
            }
          }),
        );
        try {
          await page.goto(origin);
          await page
            .getByRole("listitem")
            .filter({ hasText: "newest" })
            .waitFor({ timeout: 10000 });
          if (!legacy) {
            await page
              .getByRole("button", { name: "Earlier", exact: true })
              .click();
            await page.getByRole("alert").waitFor();
            await page
              .getByRole("button", { name: "Retry", exact: true })
              .click();
            await page
              .getByRole("button", { name: "Loading", exact: true })
              .waitFor();
            for (let i = 0; !olderRelease && i < 80; i++)
              await page.waitForTimeout(50);
            olderRelease();
            await page.getByText("Start of conversation").waitFor();
            sendLive();
            await page
              .getByRole("listitem")
              .filter({ hasText: "live" })
              .waitFor();
          }
          const ids = await page.getByRole("listitem").allTextContents();
          if (
            ids.join(",") !== (legacy ? "newest" : "earlier,newest,live") ||
            joins.join(",") !== (legacy ? "full" : "latest,before") ||
            errors.length
          )
            throw new Error("Unexpected history result");
          const firstThreadRequests = count;
          const firstThreadJoins = [...joins];
          let threadSwitch;
          if (framework === "vue") {
            await Promise.all([
              page.waitForRequest(
                (request) =>
                  request.url().endsWith("/agent/default/connect") &&
                  request.postDataJSON()?.threadId === "second-history-thread",
              ),
              page.getByRole("button", { name: "Switch thread" }).click(),
            ]);
            await page
              .getByRole("listitem")
              .first()
              .waitFor({ state: "detached" });
            releaseSwitchedThread();
            await page
              .getByText("second-thread-row", { exact: true })
              .waitFor();
            const switchedRows = await page
              .getByRole("listitem")
              .allTextContents();
            const newJoins = joins.slice(firstThreadJoins.length);
            if (
              switchedRows.join(",") !== "second-thread-row" ||
              count !== firstThreadRequests + 1 ||
              newJoins.join(",") !== (legacy ? "full" : "latest") ||
              errors.length
            )
              throw new Error(
                "Switching threads must replace the transcript with one new connection",
              );
            threadSwitch = { joins: newJoins, orderedRows: switchedRows };
          }
          await page.getByRole("button", { name: "Close view" }).click();
          await page
            .getByRole("listitem")
            .first()
            .waitFor({ state: "detached" });
          records.push({
            framework,
            engine: "Chromium " + browser.version(),
            mode: legacy ? "legacy" : "paged",
            credentialRequests: firstThreadRequests,
            joins: firstThreadJoins,
            orderedRows: ids,
            ...(threadSwitch && { threadSwitch }),
            observed: legacy
              ? ["full fallback"]
              : ["loading", "error", "retry", "end", "live"],
            errors,
          });
          console.log("case passed", framework, legacy ? "legacy" : "paged");
        } catch (e) {
          console.error(framework, {
            errors,
            joins,
            count,
            body: (
              await page
                .locator("body")
                .innerText({ timeout: 1000 })
                .catch(() => "(unavailable)")
            ).slice(0, 150),
          });
          throw e;
        } finally {
          releaseSwitchedThread();
          await page.close();
        }
      }
    } finally {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    }
  }
  console.log(JSON.stringify(records));
  if (process.env.HISTORY_REPORT)
    await writeFile(
      process.env.HISTORY_REPORT,
      JSON.stringify(records, null, 2) + "\n",
    );
} finally {
  await browser.close();
}

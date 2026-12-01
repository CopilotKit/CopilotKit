import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
const result = await build({
  entryPoints: ["browser/entry.tsx"],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  define: { "process.env.NODE_ENV": '"development"' },
});
let historyBundle;
createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (path === "/run-history") {
    res.setHeader("content-type", "text/html");
    res.end(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Thread history</title><link rel="stylesheet" href="/run-history.css"><style>body{margin:0;font-family:system-ui}#root{height:100dvh}</style><div id="root"></div><script src="/run-history.js"></script>',
    );
    return;
  }
  if (path === "/run-history.js" || path === "/run-history.css") {
    try {
      if (path.endsWith(".css")) {
        res.setHeader("content-type", "text/css");
        res.end(await readFile("dist/v2/index.css"));
      } else {
        historyBundle ??= build({
          entryPoints: ["browser/run-history.fixture.tsx"],
          outfile: "chat.js",
          bundle: true,
          write: false,
          format: "iife",
          platform: "browser",
          define: { "process.env.NODE_ENV": '"production"' },
          loader: {
            ".ttf": "dataurl",
            ".woff": "dataurl",
            ".woff2": "dataurl",
          },
        });
        res.setHeader("content-type", "text/javascript");
        res.end(
          (await historyBundle).outputFiles.find((file) =>
            file.path.endsWith(".js"),
          ).contents,
        );
      }
    } catch (error) {
      console.error(error);
      res
        .writeHead(500)
        .end("Build react-core before running the history browser tests.");
    }
    return;
  }
  res.setHeader(
    "Content-Type",
    req.url === "/bundle.js" ? "text/javascript" : "text/html",
  );
  res.end(
    req.url === "/bundle.js"
      ? result.outputFiles[0].contents
      : '<!doctype html><div id="root"></div><script src="/bundle.js"></script>',
  );
}).listen(Number(process.argv[2] ?? 15185), "127.0.0.1");

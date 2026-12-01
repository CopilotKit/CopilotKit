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
const historyBundles = new Map();
createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (path === "/run-history" || path === "/custom-run-history") {
    res.setHeader("content-type", "text/html");
    res.end(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Thread history</title><link rel="stylesheet" href="/run-history.css"><style>body{margin:0;font-family:system-ui}#root{height:100dvh}</style><div id="root"></div><script src="' +
        path +
        '.js"></script>',
    );
    return;
  }
  if (
    ["/run-history.js", "/custom-run-history.js", "/run-history.css"].includes(
      path,
    )
  ) {
    try {
      if (path.endsWith(".css")) {
        res.setHeader("content-type", "text/css");
        res.end(await readFile("dist/v2/index.css"));
      } else {
        if (!historyBundles.has(path))
          historyBundles.set(
            path,
            build({
              entryPoints: [
                path === "/custom-run-history.js"
                  ? "browser/custom-run-history.fixture.tsx"
                  : "browser/run-history.fixture.tsx",
              ],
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
            }),
          );
        res.setHeader("content-type", "text/javascript");
        res.end(
          (await historyBundles.get(path)).outputFiles.find((file) =>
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

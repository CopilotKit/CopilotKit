// Install the packed tarball into a fresh SvelteKit app, start `vite dev`, and
// require a server-rendered page with no compile errors.
//
// The unit tests import from src/, and the demo links the package from source
// (Vite never pre-bundles a linked package). Neither sees the package the way
// npm delivers it, which is how 0.1.0 shipped raw TypeScript that crashed the
// dev server of every SvelteKit app that installed it. This test is the only
// gate that consumes the real tarball.
//
// Usage: node scripts/verify-packed-consumer.mjs   (run after `pnpm build`)

import { execFileSync, spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const work = mkdtempSync(join(tmpdir(), "copilotkit-svelte-consumer-"));
const app = join(work, "app");
const port = 5199;
const { packageManager } = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
);

const write = (path, text) => {
  mkdirSync(join(app, path, ".."), { recursive: true });
  writeFileSync(join(app, path), text);
};

let server;
let output = "";

try {
  execFileSync("pnpm", ["pack", "--pack-destination", work], {
    cwd: packageDir,
    stdio: "inherit",
  });
  const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));
  if (!tarball) throw new Error("pnpm pack produced no tarball");

  write(
    "package.json",
    JSON.stringify(
      {
        name: "copilotkit-svelte-consumer",
        private: true,
        type: "module",
        // Same pnpm as the package, so the install behaves the same in CI.
        packageManager,
        dependencies: {
          "@copilotkit/svelte": `file:${join(work, tarball)}`,
          zod: "^3.23.3",
        },
        devDependencies: {
          "@sveltejs/kit": "^2.20.0",
          "@sveltejs/vite-plugin-svelte": "^5.0.0",
          svelte: "^5.28.0",
          vite: "^6.0.0",
        },
      },
      null,
      2,
    ),
  );
  // Keep pnpm from walking up into any workspace above the temp folder.
  write(
    "pnpm-workspace.yaml",
    'packages: ["."]\nonlyBuiltDependencies: ["esbuild"]\n',
  );
  write("svelte.config.js", "export default {};\n");
  write(
    "vite.config.js",
    'import { sveltekit } from "@sveltejs/kit/vite";\nimport { defineConfig } from "vite";\nexport default defineConfig({ plugins: [sveltekit()] });\n',
  );
  write(
    "src/app.html",
    "<!doctype html>\n<html><head>%sveltekit.head%</head><body><div>%sveltekit.body%</div></body></html>\n",
  );
  write(
    "src/routes/+layout.svelte",
    '<script>\n  import "@copilotkit/svelte/styles.css";\n  import { CopilotKitProvider } from "@copilotkit/svelte";\n  let { children } = $props();\n</script>\n\n<CopilotKitProvider runtimeUrl="/api/copilotkit">\n  {@render children()}\n</CopilotKitProvider>\n',
  );
  write(
    "src/routes/+page.svelte",
    '<script>\n  import { z } from "zod";\n  import { CopilotChat, registerFrontendTool } from "@copilotkit/svelte";\n\n  registerFrontendTool({\n    name: "noop",\n    description: "Does nothing",\n    parameters: z.object({}),\n    handler: async () => "ok",\n  });\n</script>\n\n<CopilotChat />\n',
  );

  execFileSync("pnpm", ["install", "--no-frozen-lockfile"], {
    cwd: app,
    stdio: "inherit",
  });

  server = spawn(
    join(app, "node_modules/.bin/vite"),
    ["dev", "--port", String(port), "--strictPort"],
    { cwd: app, stdio: ["ignore", "pipe", "pipe"] },
  );
  server.stdout.on("data", (chunk) => (output += chunk));
  server.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolveExit) => server.on("exit", resolveExit));

  let response;
  const deadline = Date.now() + 120_000;
  while (!response && Date.now() < deadline) {
    if (server.exitCode !== null) break;
    try {
      response = await fetch(`http://localhost:${port}/`);
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const body = response ? await response.text() : "";
  // Give the dependency optimizer a moment to report late errors.
  await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);

  const problems = [];
  if (!response) problems.push("the dev server never answered");
  else if (response.status !== 200)
    problems.push(`GET / returned ${response.status}`);
  if (response && !body.includes("copilotkit"))
    problems.push("the rendered page contains no CopilotKit markup");
  if (/error|unexpected token|effect_orphan/i.test(output))
    problems.push("the dev server logged an error");

  if (problems.length) {
    console.error(output);
    for (const problem of problems) console.error(`::error::${problem}`);
    process.exitCode = 1;
  } else {
    console.log(
      `Packed consumer OK: ${tarball} installed, GET / returned 200 with CopilotKit markup.`,
    );
  }
} finally {
  server?.kill();
  rmSync(work, { recursive: true, force: true });
}

import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

if (process.platform === "darwin") {
  throw new Error(
    "Mac host browser execution is disabled. See scripts/local-browser/README.md for isolated suites.",
  );
}
export default defineConfig({
  testDir: ".",
  outputDir: join(tmpdir(), "copilotkit-opengenui-playwright"),
  testMatch: "*.spec.ts",
  workers: 1,
  use: { baseURL: "http://127.0.0.1:15185" },
  webServer: {
    command: "node browser/server.mjs",
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    url: "http://127.0.0.1:15185",
    reuseExistingServer: false,
  },
});

import { sveltekit } from "@sveltejs/kit/vite";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));

export default ({ mode }: { mode: string }) => {
  process.env = { ...process.env, ...loadEnv(mode, process.cwd(), "") };
  return {
    plugins: [sveltekit()],
    ssr: {
      noExternal: [
        "@copilotkit/svelte",
        "@copilotkit/core",
        "@copilotkit/shared",
        "@copilotkit/web-components",
        "@copilotkit/web-inspector",
      ],
    },
    server: {
      fs: {
        allow: [packageRoot],
      },
    },
    optimizeDeps: {
      include: [
        "@copilotkit/core",
        "@copilotkit/shared",
        "@copilotkit/shared > partial-json",
        // highlight.js ships CommonJS. The demo consumes @copilotkit/svelte as a
        // linked file: dependency, so Vite does not pre-bundle it automatically
        // and the bare `lib/index.js` would be served without a default export.
        "highlight.js",
      ],
      exclude: ["@copilotkit/svelte", "svelte/internal/client"],
    },
  };
};

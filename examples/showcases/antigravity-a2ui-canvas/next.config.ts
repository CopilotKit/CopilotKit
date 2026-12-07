import type { NextConfig } from "next";
import { fileURLToPath } from "node:url";

const nextConfig: NextConfig = {
  // Next.js 16.3 writes AGENTS.md and CLAUDE.md into the project when `next dev`
  // detects an AI coding agent. Keep the project as it was scaffolded.
  agentRules: false,
  // The dev badge sits over the chat input and shows up in demo recordings.
  devIndicators: false,
  // Pin the root to this folder. Otherwise a lockfile in a parent folder
  // becomes the workspace root. This value also sets the file tracing root.
  turbopack: { root: fileURLToPath(new URL(".", import.meta.url)) },
  serverExternalPackages: ["@copilotkit/runtime"],
  env: {
    // NEXT_PUBLIC_* resolves at build time while the Runtime reads the project key
    // per request. Provide CPK_INTELLIGENCE_API_KEY during the host build so the
    // browser gate matches the managed Runtime configuration.
    NEXT_PUBLIC_COPILOTKIT_THREADS_ENABLED:
      process.env.CPK_INTELLIGENCE_API_KEY?.startsWith("cpk")
        ? "true"
        : "false",
  },
  typescript: {
    // HttpAgent type mismatch with CopilotRuntime — pending upstream fix in @copilotkit/runtime
    ignoreBuildErrors: true,
  },
};

export default nextConfig;

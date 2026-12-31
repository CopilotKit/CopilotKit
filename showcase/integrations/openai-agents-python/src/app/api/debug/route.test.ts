import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

const ENV_KEYS = [
  "SHOWCASE_DEBUG_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_TRANSCRIPTION_API_KEY",
  "AGENT_URL",
] as const;

describe("/api/debug env diagnostics", () => {
  const originalEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of ENV_KEYS) originalEnv.set(key, process.env[key]);

    process.env.SHOWCASE_DEBUG_TOKEN = "t";
    delete process.env.OPENAI_API_KEY;
    process.env.OPENAI_TRANSCRIPTION_API_KEY = "sk-voice";
    process.env.AGENT_URL = "http://127.0.0.1:9";

    // The agent health probe must fail fast without any network access.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("agent unreachable"))),
    );
  });

  afterEach(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.unstubAllGlobals();
  });

  it("reports the dedicated voice transcription credential separately", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/debug", {
        headers: { "x-debug-token": "t" },
      }),
    );

    expect(res.status).toBe(200);
    const { env } = await res.json();
    expect(env.OPENAI_API_KEY).toBe("NOT SET");
    expect(env.OPENAI_TRANSCRIPTION_API_KEY).toBe("set");
    expect(Object.keys(env)).toHaveLength(3);
  });
});

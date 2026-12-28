import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { closeThreadRoutes } from "./voice-route-hooks";

const INTEGRATIONS_DIR = fileURLToPath(new URL("../..", import.meta.url));
const VOICE_ROUTE = "src/app/api/copilotkit-voice/[[...slug]]/route.ts";

function statusFor(method: string): number | undefined {
  try {
    closeThreadRoutes({ route: { method } });
    return undefined;
  } catch (thrown) {
    // The runtime only short-circuits on a thrown Response.
    expect(thrown).toBeInstanceOf(Response);
    return (thrown as Response).status;
  }
}

describe("closeThreadRoutes", () => {
  it.each([
    "threads/list",
    "threads/messages",
    "threads/events",
    "threads/state",
    "threads/subscribe",
    "threads/update",
    "threads/archive",
  ])("answers %s with 404", (method) => {
    expect(statusFor(method)).toBe(404);
  });

  it.each([
    "threads/clear",
    "info",
    "transcribe",
    "agent/run",
    "agent/connect",
    "agent/stop",
  ])("lets %s through", (method) => {
    expect(statusFor(method)).toBeUndefined();
  });
});

describe("voice routes", () => {
  const slugs = readdirSync(INTEGRATIONS_DIR).filter((slug) =>
    existsSync(path.join(INTEGRATIONS_DIR, slug, VOICE_ROUTE)),
  );

  it("finds the voice routes", () => {
    expect(slugs.length).toBeGreaterThan(0);
  });

  it.each(slugs)("%s closes the thread routes", (slug) => {
    const source = readFileSync(
      path.join(INTEGRATIONS_DIR, slug, VOICE_ROUTE),
      "utf8",
    );
    expect(source).toContain(
      'import { closeThreadRoutes } from "../../../../../_shared/ts/voice-route-hooks";',
    );
    expect(source).toContain("hooks: { onBeforeHandler: closeThreadRoutes },");
  });

  it.each(slugs)("%s has the shared hook in its image build", (slug) => {
    const dockerfile = readFileSync(
      path.join(INTEGRATIONS_DIR, slug, "Dockerfile"),
      "utf8",
    );
    // Some images copy everything, others list each shared file.
    expect(dockerfile).toMatch(
      /^COPY (?:--\S+ )*(?:\. |_shared\/ts\/voice-route-hooks\.ts )/m,
    );
  });
});

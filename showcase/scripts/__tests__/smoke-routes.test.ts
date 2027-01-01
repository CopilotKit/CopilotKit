import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { globSync } from "glob";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REPO_ROOT } from "./paths";

/**
 * `GET /api/smoke` must test the service that serves it. The routes used to
 * prefer `NEXT_PUBLIC_BASE_URL` over localhost, so one Railway variable that
 * pointed at the main Showcase site made the strands-typescript check test that
 * site and return 502 while the demo was healthy (#8974). These tests run each
 * integration's real handler with that variable set.
 */

// The integrations are standalone npm projects, so `next` is not installed
// here. The handlers only use `NextResponse.json`, which `Response` also has.
vi.mock("next/server", () => ({ NextResponse: Response }));

const INTEGRATIONS_DIR = resolve(REPO_ROOT, "showcase/integrations");
const PORT = "4321";

const integrations = globSync("*/src/app/api/smoke/route.ts", {
  cwd: INTEGRATIONS_DIR,
  posix: true,
})
  .map((match) => match.split("/")[0])
  .sort();

async function runSmoke(slug: string, runtimeResponse: Response) {
  const fetchMock = vi.fn<typeof fetch>(async () => runtimeResponse);
  vi.stubGlobal("fetch", fetchMock);

  const routePath = resolve(
    INTEGRATIONS_DIR,
    slug,
    "src/app/api/smoke/route.ts",
  );
  const route: { GET: () => Promise<Response> } = await import(routePath);
  const response = await route.GET();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  return {
    response,
    body: await response.json(),
    target: new URL(String(fetchMock.mock.calls[0][0])),
  };
}

it("finds the integration smoke routes", () => {
  expect(integrations).toContain("strands-typescript");
  expect(integrations.length).toBeGreaterThan(1);
});

describe.each(integrations)("%s /api/smoke", (slug) => {
  beforeEach(() => {
    vi.stubEnv("PORT", PORT);
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://showcase.copilotkit.dev");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("calls a runtime route of its own service", async () => {
    const { response, target } = await runSmoke(
      slug,
      new Response("data: {}\n\n"),
    );

    expect(target.origin).toBe(`http://localhost:${PORT}`);
    expect(
      existsSync(resolve(INTEGRATIONS_DIR, slug, `src/app${target.pathname}`)),
    ).toBe(true);
    expect(response.status).toBe(200);
  });

  it("reports its own slug on success and on failure", async () => {
    const ok = await runSmoke(slug, new Response("data: {}\n\n"));
    expect(ok.body).toMatchObject({ status: "ok", integration: slug });

    const failed = await runSmoke(slug, new Response("no", { status: 403 }));
    expect(failed.response.status).toBe(502);
    expect(failed.body).toMatchObject({
      status: "error",
      integration: slug,
      stage: "runtime_response",
    });
  });
});

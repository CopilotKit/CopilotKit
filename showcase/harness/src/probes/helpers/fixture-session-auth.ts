import type { Route } from "playwright";
import { z } from "zod";

type ProbeBrowserRoute = {
  continue(options?: { postData?: string }): Promise<void>;
  abort?: Route["abort"];
  fulfill?: Route["fulfill"];
};

type ProbeBrowserRequest = {
  url(): string;
  method(): string;
  postData(): string | null;
  headers?(): Record<string, string>;
};

export type ProbeBrowserPage = {
  route?(
    pattern: RegExp,
    handler: (
      route: ProbeBrowserRoute,
      request: ProbeBrowserRequest,
    ) => Promise<void>,
  ): Promise<unknown>;
};

const sessionPath = "/api/copilotkit/session";
const fixtureKeyHeader = "x-showcase-fixture-key";
const keyMapping = z.record(z.string().regex(/^[a-f0-9]{64}$/));

function sessionUrl(origin: string): string {
  const url = new URL(origin);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    origin !== url.origin ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && local))
  ) {
    throw new Error();
  }
  return `${origin}${sessionPath}`;
}

export async function installFixtureSessionAuth(
  page: ProbeBrowserPage,
  setting = process.env.SHOWCASE_FIXTURE_SESSION_KEYS,
): Promise<void> {
  if (!page.route || !setting) return;

  let keys: Map<string, string>;
  try {
    keys = new Map(
      Object.entries(keyMapping.parse(JSON.parse(setting))).map(
        ([origin, key]) => [sessionUrl(origin), key],
      ),
    );
  } catch {
    throw new Error(
      "SHOWCASE_FIXTURE_SESSION_KEYS must map HTTPS origins (or local HTTP origins) to 64-digit lowercase hex keys.",
    );
  }
  if (keys.size === 0) return;

  const escapedUrls = [...keys.keys()].map((url) =>
    url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  await page.route(
    new RegExp("^(?:" + escapedUrls.join("|") + ")$"),
    async (route, request) => {
      const key = keys.get(request.url());
      if (request.method() !== "POST" || !key) {
        await route.continue();
        return;
      }
      if (!route.abort || !route.fulfill || !request.headers) {
        throw new Error(
          "Fixture session authentication requires Playwright route support.",
        );
      }

      // Keep the credential out of Chromium and Playwright request logs.
      const headers = new Headers({ [fixtureKeyHeader]: key });
      const browserHeaders = request.headers();
      for (const name of ["authorization", "content-type", "x-test-id"]) {
        if (browserHeaders[name]) headers.set(name, browserHeaders[name]);
      }
      try {
        const response = await fetch(request.url(), {
          method: "POST",
          headers,
          body: request.postData(),
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status >= 300 && response.status < 400) {
          await route.abort();
          return;
        }
        await route.fulfill({
          status: response.status,
          headers: {
            "content-type":
              response.headers.get("content-type") ?? "application/json",
            "cache-control": "no-store",
          },
          body: Buffer.from(await response.arrayBuffer()),
        });
      } catch {
        await route.abort().catch(() => {});
      }
    },
  );
}

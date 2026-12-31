import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test } from "vitest";

import config from "../../integrations/ms-agent-harness-dotnet/playwright.config";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const fixturesRoot = resolve(
  repositoryRoot,
  "showcase/aimock/d6/ms-agent-harness-dotnet",
);

interface FixtureFile {
  fixtures?: { match?: { context?: string } }[];
}

test("sends the slug required by its context-scoped fixtures", () => {
  const contexts = new Set(
    readdirSync(fixturesRoot)
      .filter((file) => file.endsWith(".json"))
      .flatMap((file) => {
        const { fixtures = [] } = JSON.parse(
          readFileSync(resolve(fixturesRoot, file), "utf8"),
        ) as FixtureFile;
        return fixtures
          .map((fixture) => fixture.match?.context)
          .filter((context): context is string => Boolean(context));
      }),
  );

  expect([...contexts]).toEqual(["ms-agent-harness-dotnet"]);
  expect(config.use?.extraHTTPHeaders?.["X-AIMock-Context"]).toBe(
    "ms-agent-harness-dotnet",
  );
});

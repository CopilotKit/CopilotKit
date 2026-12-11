import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fixtureSuggestions } from "../src/lib/fixture-suggestions";

for (const [demo, suggestions] of Object.entries(fixtureSuggestions)) {
  test(`the ${demo} fixture preview suggests prompts that match its fixtures`, () => {
    const { fixtures } = JSON.parse(
      readFileSync(
        new URL(`../../../aimock/d6/omnara/${demo}.json`, import.meta.url),
        "utf8",
      ),
    ) as { fixtures: { match: { userMessage: string; context: string } }[] };
    assert.ok(suggestions.length > 0);
    for (const { message } of suggestions) {
      assert.ok(
        fixtures.some(
          ({ match }) =>
            match.context === "omnara" && message.includes(match.userMessage),
        ),
        `Missing Omnara fixture for "${message}"`,
      );
    }
  });
}

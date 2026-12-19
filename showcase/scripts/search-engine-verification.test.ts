import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const shellDocs = new URL("../shell-docs/", import.meta.url);

describe("docs.copilotkit.ai search engine verification", () => {
  it("serves the IndexNow key file from the site root and holds only the key", () => {
    const publicDir = fileURLToPath(new URL("public/", shellDocs));
    const files = readdirSync(publicDir).filter((file) =>
      /^[0-9a-f]{32}\.txt$/.test(file),
    );
    expect(files).toHaveLength(1);
    expect(readFileSync(`${publicDir}/${files[0]}`, "utf8")).toBe(
      files[0].replace(".txt", ""),
    );
  });

  it("sets the Yandex and Seznam verification tokens in the root layout's metadata", () => {
    const layout = readFileSync(
      new URL("src/app/layout.tsx", shellDocs),
      "utf8",
    );
    // The root metadata also holds the site-wide SEO fields, so the tokens
    // can sit among other keys. A second `metadata` export would break the
    // Next.js build, so the layout must have exactly one.
    expect(layout.match(/export const metadata\b/g)).toHaveLength(1);
    expect(layout).toMatch(
      /export const metadata: Metadata = \{[^]*?\n  verification: \{\s*yandex: "06a3e0811089939b",\s*other: \{ "seznam-wmt": "7C3zsWQWm7ATjOy8LOhqLJgyf3Vck627" \},\s*\},\n(?:[^]*?\n)?\};/,
    );
  });
});

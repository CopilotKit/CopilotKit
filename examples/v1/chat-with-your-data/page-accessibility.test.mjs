import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const pageSource = readFileSync(
  new URL("./app/page.tsx", import.meta.url),
  "utf8",
);

test("announces the Suspense fallback while the dashboard loads", () => {
  const fallbackSource = pageSource.match(
    /fallback=\{([\s\S]*?)\n      \}\n    >/,
  )?.[1];

  assert.ok(fallbackSource, "expected the page to define a Suspense fallback");
  assert.match(fallbackSource, /role="status"/);
  assert.match(fallbackSource, /aria-live="polite"/);
  assert.match(fallbackSource, /className="sr-only">Loading dashboard/);
  assert.match(fallbackSource, /aria-hidden="true"/);
});

test("opens the sidebar after mount, and only where the dashboard has room", () => {
  const assistantSource = pageSource.match(
    /function DataAssistant\(\) \{([\s\S]*?)\n\}/,
  )?.[1];

  assert.ok(assistantSource, "expected a DataAssistant component");
  assert.doesNotMatch(pageSource, /defaultOpen/);
  assert.match(assistantSource, /useState\(false\)/);
  assert.match(
    assistantSource,
    /useEffect\(\(\) => \{\s*if \(window\.matchMedia\(ROOM_FOR_SIDEBAR\)\.matches\) setChatOpen\(true\);\s*\}, \[\]\);/,
  );
  assert.match(pageSource, /const ROOM_FOR_SIDEBAR = "\(min-width: 1280px\)";/);
  assert.match(
    assistantSource,
    /open=\{chatOpen\}\s*onOpenChange=\{setChatOpen\}/,
  );
});

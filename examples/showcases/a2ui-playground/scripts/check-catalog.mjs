/**
 * Verifies every catalog component renders its sample on its /components/<name> page without validation errors.
 * Prints the findings as JSON and exits 1 when any preview is pending, failed or empty, or a page threw.
 */
if (process.platform === "darwin") {
  throw new Error(
    "The installed Chrome helper is disabled on Mac. See scripts/local-browser/README.md.",
  );
}
const { default: puppeteer } = await import("puppeteer-core");
import { componentNames, openComponent } from "./lib-components.mjs";
const b = await puppeteer.launch({
  executablePath:
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  args: ["--use-gl=angle", "--enable-webgl"],
  defaultViewport: { width: 1440, height: 1200 },
});
const p = await b.newPage();
const errors = [];
p.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
const names = await componentNames(p);
const res = {
  total: names.length,
  pending: [],
  noSample: [],
  failed: [],
  empty: [],
};
for (const n of names) {
  if (!(await openComponent(p, n))) {
    res.noSample.push(n);
    continue;
  }
  const r = await p.$eval(`[data-preview="${n}"]`, (s) => ({
    pending: s.textContent.includes("renderer pending"),
    noSample: s.textContent.includes("no sample"),
    failed: !!s.querySelector('[role="alert"]'),
    empty: s.getBoundingClientRect().height < 40,
  }));
  for (const k of ["pending", "noSample", "failed", "empty"])
    if (r[k]) res[k].push(n);
}
console.log(JSON.stringify({ ...res, pageErrors: errors }, null, 2));
await b.close();
process.exitCode =
  res.pending.length + res.failed.length + res.empty.length + errors.length
    ? 1
    : 0;

import { describe, expect, it } from "vitest";
import { parseDay } from "../bi/format";

describe("parseDay", () => {
  it("reads a calendar day as a local date", () => {
    const day = parseDay("2026-02-28");
    expect(day?.getFullYear()).toBe(2026);
    expect(day?.getMonth()).toBe(1);
    expect(day?.getDate()).toBe(28);
    expect(parseDay("2028-02-29")?.getDate()).toBe(29);
  });

  it("rejects a day the calendar does not have, rather than rolling it over", () => {
    expect(parseDay("2026-02-31")).toBeUndefined();
    expect(parseDay("2026-02-29")).toBeUndefined();
    expect(parseDay("2026-13-01")).toBeUndefined();
    expect(parseDay("2026-04-00")).toBeUndefined();
    expect(parseDay("not a day")).toBeUndefined();
    expect(parseDay(20260201)).toBeUndefined();
  });
});

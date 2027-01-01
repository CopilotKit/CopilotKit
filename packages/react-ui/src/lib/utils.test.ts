import * as utils from "./utils";

describe("emptyTest", () => {
  it("should be truthy", () => {
    expect(true).toBeTruthy();
  });
});

describe("formatDate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the calendar day of ISO date-only strings", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(utils.formatDate("2026-10-19")).toBe("October 19, 2026");
    expect(utils.formatDate("2026-01-01")).toBe("January 1, 2026");
  });
});

import { expect, test } from "vitest";

import { availableCardInfo, demoCardExpiration } from "./payment-info";

test("demo cards expire three years out, so they never read as expired", () => {
  expect(demoCardExpiration(new Date(2026, 11, 2))).toBe("12/29");
  expect(demoCardExpiration(new Date(2097, 0, 1))).toBe("12/00");

  const thisYear = new Date().getFullYear() % 100;
  for (const card of availableCardInfo) {
    const [month, year] = card.cardExpiration.split("/").map(Number);
    expect(month).toBe(12);
    expect((year - thisYear + 100) % 100).toBe(3);
  }
});

import { test, expect } from "@playwright/test";

const EXAMPLE = process.env.EXAMPLE ?? "form-filling";

test.describe("form-filling", () => {
  test.skip(EXAMPLE !== "form-filling", `EXAMPLE=${EXAMPLE}`);

  test("loads", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "Security Incident Report" }),
    ).toBeVisible();
    // The shared demo header links to this example's source.
    await expect(
      page.getByRole("link", { name: /View source/i }),
    ).toHaveAttribute(
      "href",
      "https://github.com/CopilotKit/CopilotKit/tree/main/examples/v1/form-filling",
    );
  });
});

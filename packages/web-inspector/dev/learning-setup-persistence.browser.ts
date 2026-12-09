import { expect, test } from "./browser-test.js";

for (const transport of ["rest", "single"] as const) {
  test(`restores copied Learning setup over ${transport}`, async ({
    context,
    page,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: "http://127.0.0.1:5177",
    });
    await page.goto(
      `/learning-states.html?state=landing&preserveSetup=true&transport=${transport}`,
      { waitUntil: "domcontentloaded" },
    );
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true", {
      timeout: 15_000,
    });

    await page
      .getByRole("button", { name: "Copy setup prompt for Automatic Learning" })
      .click();

    const setup = page.getByRole("region", {
      name: "Automatic Learning setup",
    });
    await expect(setup.getByText("1 of 3 steps")).toBeVisible();
    await expect(
      setup.getByRole("heading", {
        name: "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
      }),
    ).toBeVisible();
    await expect(
      setup.getByRole("heading", { name: "Copy the setup prompt" }),
    ).toBeVisible();
    await expect(setup.locator(".step").first()).toHaveClass(/complete/);
    await expect(
      page.locator('[data-inspector-locked-feature="memory"]'),
    ).toHaveCount(0);

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true", {
      timeout: 15_000,
    });
    await expect(setup.getByText("1 of 3 steps")).toBeVisible();
    await expect(
      setup.getByRole("heading", {
        name: "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
      }),
    ).toBeVisible();
    await expect(
      setup.getByRole("heading", { name: "Copy the setup prompt" }),
    ).toBeVisible();
    await expect(setup.locator(".step").first()).toHaveClass(/complete/);
    await expect(
      page.locator('[data-inspector-locked-feature="memory"]'),
    ).toHaveCount(0);
  });
}

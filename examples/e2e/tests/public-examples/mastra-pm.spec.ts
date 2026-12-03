import { test, expect } from "@playwright/test";

const EXAMPLE = process.env.EXAMPLE ?? "form-filling";

// Use domcontentloaded because the team avatars load from ui-avatars.com.
// When that host stalls from the CI runners, the default "load" waitUntil
// never fires, even though the board has rendered.
const GOTO_OPTIONS = { waitUntil: "domcontentloaded" } as const;

test.describe("mastra-pm", () => {
  test.skip(EXAMPLE !== "mastra-pm", `EXAMPLE=${EXAMPLE}`);

  // The team and task cards load avatar images from ui-avatars.com. When that
  // host is slow or unreachable from a CI runner, the images never finish, so
  // the page "load" event never fires and `page.goto` hangs until the test
  // timeout. Serve a local stub so the smoke test does not depend on it.
  test.beforeEach(async ({ page }) => {
    await page.route("https://ui-avatars.com/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"/>',
      }),
    );
  });

  test("loads the project, team, and task board with a v2 runtime", async ({
    page,
    request,
  }) => {
    await page.goto("/", GOTO_OPTIONS);
    await expect(
      page.getByRole("heading", { name: "My Project", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Team Members", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "In Progress", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Build the product", { exact: true }).first(),
    ).toBeVisible();

    // On wide screens the page opens the chat after it loads, and the sidebar
    // slides in while the board narrows. Measure once both have settled.
    await expect
      .poll(async () => {
        const board = await page.getByRole("main").boundingBox();
        const sidebar = await page
          .getByRole("complementary", { name: "Copilot chat sidebar" })
          .boundingBox();
        if (!board || !sidebar) return Number.POSITIVE_INFINITY;
        return board.x + board.width - sidebar.x;
      })
      .toBeLessThanOrEqual(1);

    const info = await request.get("/api/copilotkit/info");
    expect(info.ok()).toBe(true);
    expect(await info.json()).toMatchObject({
      agents: { default: expect.any(Object) },
    });
  });

  test("agent state updates the board through the v2 chat transport", async ({
    page,
  }) => {
    await page.route("**/api/copilotkit/agent/default/run", async (route) => {
      const input = route.request().postDataJSON();
      const events = [
        { type: "RUN_STARTED", threadId: input.threadId, runId: input.runId },
        {
          type: "STATE_SNAPSHOT",
          snapshot: {
            ...input.state,
            projectName: "Release planning",
            tasks: [
              {
                id: 2,
                name: "Ship the v2 examples",
                description: "Verify all dashboard starters",
                status: "done",
                assignedTo: 1,
              },
            ],
          },
        },
        {
          type: "TEXT_MESSAGE_START",
          messageId: "pm-reply",
          role: "assistant",
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: "pm-reply",
          delta: "Updated the project board.",
        },
        { type: "TEXT_MESSAGE_END", messageId: "pm-reply" },
        { type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId },
      ];
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: events
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(""),
      });
    });
    await page.goto("/", GOTO_OPTIONS);
    await expect(
      page.getByRole("heading", { name: "My Project", exact: true }),
    ).toBeVisible();
    const input = page.locator("textarea");
    await expect(input).toBeEnabled();
    await input.fill("Mark the v2 examples ready to ship.");
    const sendButton = page
      .getByRole("complementary", { name: "Copilot chat sidebar" })
      .locator("button")
      .last();
    await expect(sendButton).toBeEnabled();
    await sendButton.click();
    await expect(
      page.getByRole("heading", { name: "Release planning", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Ship the v2 examples", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Updated the project board.", { exact: true }),
    ).toBeVisible();
  });
});

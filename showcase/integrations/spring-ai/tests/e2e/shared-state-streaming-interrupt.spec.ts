import { test, expect } from "@playwright/test";
import net from "node:net";
import type { AddressInfo } from "node:net";

// A write_document draft streams into `documentDraft`; the committed
// `document` changes only with the final snapshot. When the browser loses the
// connection mid-stream, the draft must not stay on screen and must not be
// sent back as state on the next turn.
//
// The browser talks to the app through a local TCP proxy so the test can cut
// the real connection (all sockets destroyed) in the middle of the stream.
//
// Needs the spring-ai aimock fixture "Write a long draft that the connection
// will interrupt" (aimock/d6/spring-ai/shared-state-streaming.json), which
// streams the tool arguments slowly.
const INTERRUPT_PROMPT =
  "Write a long draft that the connection will interrupt";
const DRAFT_MARKER = "INTERRUPTED DRAFT MARKER";

function startProxy(target: URL) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 80), target.hostname);
    sockets.add(client);
    sockets.add(upstream);
    const drop = () => {
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on("close", drop);
    upstream.on("close", drop);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  return {
    listen: () =>
      new Promise<number>((resolve) =>
        server.listen(0, "127.0.0.1", () =>
          resolve((server.address() as AddressInfo).port),
        ),
      ),
    // Reset every open connection, like a dropped network link.
    cut: () => {
      for (const socket of sockets) socket.resetAndDestroy();
      sockets.clear();
    },
    // Stop accepting connections and reset the open ones (the dev server's
    // HMR websocket would otherwise keep server.close() waiting).
    close: () => {
      server.close();
      for (const socket of sockets) socket.resetAndDestroy();
      sockets.clear();
    },
  };
}

test.describe("State Streaming: interrupted connection", () => {
  test("a draft does not survive a lost connection on screen or in the next turn", async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60000); // the fixture streams slowly on purpose
    const proxy = startProxy(new URL(baseURL ?? "http://localhost:3000"));
    const port = await proxy.listen();
    try {
      await page.goto(`http://127.0.0.1:${port}/demos/shared-state-streaming`);
      const input = page.getByPlaceholder("Ask me to write something...");
      const charCount = page.locator('[data-testid="document-char-count"]');
      const liveBadge = page.locator('[data-testid="document-live-badge"]');
      const content = page.locator('[data-testid="document-content"]');

      // Wait until the chat is ready (suggestion pills rendered) before typing.
      await expect(
        page.getByRole("button", { name: "Write a short poem" }),
      ).toBeVisible({
        timeout: 20000,
      });
      await input.fill(INTERRUPT_PROMPT);
      await input.press("Enter");

      // The draft is on screen while the run is live.
      await expect(content).toContainText(DRAFT_MARKER, { timeout: 20000 });
      await expect(liveBadge).toBeVisible();

      // Cut the real connection in the middle of the stream (well before the
      // ~11 s the fixture needs to finish).
      proxy.cut();
      await expect(liveBadge).toHaveCount(0, { timeout: 20000 });

      // Outcome 1: the committed (empty) document is shown, not the draft.
      await expect(charCount).toHaveText("0 chars");
      await expect(page.getByText(DRAFT_MARKER)).toHaveCount(0);

      // Outcome 2: the next turn does not send the draft back as state.
      const nextRun = page.waitForRequest(
        (req) =>
          req.method() === "POST" &&
          req.url().includes("/api/copilotkit") &&
          (req.postData() ?? "").includes(
            "Write a short poem about autumn leaves",
          ),
        { timeout: 20000 },
      );
      await input.fill("Write a short poem about autumn leaves.");
      await input.press("Enter");
      const body = (await nextRun).postData() ?? "";
      expect(body).not.toContain(DRAFT_MARKER);
      expect(body).not.toContain("documentDraft");
    } finally {
      proxy.close();
    }
  });
});

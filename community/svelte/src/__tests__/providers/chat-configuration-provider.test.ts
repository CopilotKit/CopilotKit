import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import Consumer from "./chat-config-consumer.svelte";
import Harness from "./chat-config-provider-harness.svelte";

function readConfig(container: HTMLElement) {
  return JSON.parse(container.querySelector("output")?.textContent ?? "null");
}

describe("useCopilotChatConfiguration", () => {
  it("returns null without a provider", () => {
    const view = render(Consumer);
    expect(readConfig(view.container)).toBeNull();
  });

  it("exposes agent, thread, and labels from the provider", () => {
    const view = render(Harness, {
      props: {
        agentId: "agent-a",
        threadId: "thread-a",
        labels: { chatInputPlaceholder: "Ask" },
      },
    });

    expect(readConfig(view.container)).toEqual(
      expect.objectContaining({
        agentId: "agent-a",
        threadId: "thread-a",
        explicit: true,
        labels: { chatInputPlaceholder: "Ask" },
      }),
    );
  });

  it("switches the active thread imperatively", async () => {
    const view = render(Harness, { props: { agentId: "agent-a" } });

    await fireEvent.click(view.getByTestId("select"));

    expect(readConfig(view.container).threadId).toBe("thread-b");
  });

  it("mints a fresh, non-explicit thread on startNewThread", async () => {
    const view = render(Harness, {
      props: { agentId: "agent-a", threadId: "thread-a" },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // Controlled threads ignore imperative switching; drop the prop first.
    await view.rerender({ agentId: "agent-a", threadId: undefined });
    await waitFor(() => expect(readConfig(view.container).explicit).toBe(true));

    await fireEvent.click(view.getByTestId("new"));

    const config = readConfig(view.container);
    expect(config.threadId).not.toBe("thread-a");
    expect(config.explicit).toBe(false);
  });

  it("tracks modal and drawer open state", async () => {
    const view = render(Harness, { props: { agentId: "agent-a" } });

    await fireEvent.click(view.getByTestId("toggle-modal"));
    await fireEvent.click(view.getByTestId("toggle-drawer"));

    const config = readConfig(view.container);
    expect(config.modalOpen).toBe(true);
    expect(config.drawerOpen).toBe(true);
  });

  it("tracks registered drawers until their cleanup runs", async () => {
    const view = render(Harness, { props: { agentId: "agent-a" } });

    await fireEvent.click(view.getByTestId("register-drawer"));
    expect(readConfig(view.container).drawerRegistered).toBe(true);

    await fireEvent.click(view.getByTestId("release-drawer"));
    expect(readConfig(view.container).drawerRegistered).toBe(false);
  });

  it("ignores imperative thread changes while threadId is controlled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const view = render(Harness, {
      props: { agentId: "agent-a", threadId: "thread-a" },
    });

    await fireEvent.click(view.getByTestId("select"));

    expect(readConfig(view.container).threadId).toBe("thread-a");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("setActiveThreadId"),
    );
    warn.mockRestore();
  });

  it("keeps labels reactive when the provider prop changes", async () => {
    const view = render(Harness, {
      props: { agentId: "agent-a", labels: { title: "One" } },
    });
    expect(readConfig(view.container).labels).toEqual({ title: "One" });

    await view.rerender({
      agentId: "agent-a",
      labels: { title: "Two" },
    });

    await waitFor(() =>
      expect(readConfig(view.container).labels).toEqual({ title: "Two" }),
    );
  });
});

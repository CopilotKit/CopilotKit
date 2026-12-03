import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Harness from "./provider-harness.svelte";

describe("CopilotKitProvider", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              version: "test",
              agents: {},
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
      ),
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  it("provides merged configuration and updates it reactively", async () => {
    const view = render(Harness);

    await waitFor(() =>
      expect(view.getByTestId("runtime-url").textContent).toBe(
        "https://runtime-a.test",
      ),
    );
    expect(JSON.parse(view.getByTestId("headers").textContent ?? "{}")).toEqual(
      {
        "X-Test": "a",
        "X-CopilotCloud-Public-Api-Key": "ck_pub_test",
      },
    );

    await fireEvent.click(view.getByTestId("update-provider"));
    await waitFor(() =>
      expect(view.getByTestId("runtime-url").textContent).toBe(
        "https://runtime-b.test",
      ),
    );
    expect(JSON.parse(view.getByTestId("headers").textContent ?? "{}")).toEqual(
      {
        "X-Test": "b",
        "X-CopilotCloud-Public-Api-Key": "ck_pub_test",
      },
    );
  });

  it("does not drop a second tool call when the first call ends", async () => {
    vi.useFakeTimers();
    const view = render(Harness);

    await fireEvent.click(view.getByTestId("overlap-tool-calls"));
    await vi.runAllTimersAsync();

    expect(
      JSON.parse(view.getByTestId("executing-tool-calls").textContent ?? "[]"),
    ).toEqual(["call-b"]);
    vi.useRealTimers();
  });

  it("exposes credentials-only prop changes through the context", async () => {
    const view = render(Harness);
    await waitFor(() =>
      expect(view.getByTestId("credentials").textContent).toBe("include"),
    );
    const headers = view.getByTestId("headers").textContent;
    await fireEvent.click(view.getByTestId("update-credentials"));
    await waitFor(() =>
      expect(view.getByTestId("credentials").textContent).toBe("omit"),
    );
    expect(view.getByTestId("runtime-url").textContent).toBe(
      "https://runtime-a.test",
    );
    expect(view.getByTestId("headers").textContent).toBe(headers);
  });

  it("preserves hook-registered frontend tools after provider synchronization", async () => {
    const view = render(Harness);

    await fireEvent.click(view.getByTestId("check-frontend-tool"));

    expect(view.getByTestId("frontend-tool-registered").textContent).toBe(
      "true",
    );
  });

  it("bridges named frontend tools without parameters to scoped renderers", async () => {
    const view = render(Harness);
    await fireEvent.click(view.getByTestId("check-auto-renderer"));
    expect(view.getByTestId("auto-renderer-registered").textContent).toBe(
      "true",
    );
  });
});

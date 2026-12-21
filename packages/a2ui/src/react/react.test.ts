import { act, cleanup, render } from "@testing-library/react";
import { StrictMode, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { basicCatalog } from "../catalogs/basic/catalog";
import { A2uiClient, A2uiSurfaces, useA2ui } from "./index";
import type { A2uiReply, UseA2ui, UseA2uiOptions } from "./index";

const lines = [
  {
    version: "1.0",
    createSurface: { surfaceId: "s", catalogId: basicCatalog.id },
  },
  {
    version: "1.0",
    updateComponents: {
      surfaceId: "s",
      components: [
        { id: "root", component: "Column", children: ["go"] },
        {
          id: "go",
          component: "Button",
          child: "label",
          action: { event: { name: "pick", context: {} } },
        },
        { id: "label", component: "Text", text: "Pick" },
      ],
    },
  },
].map((m) => JSON.stringify(m));

const reply = (count: number): A2uiReply => ({
  id: "m1",
  role: "assistant",
  content: `Here.\n\`\`\`a2ui\n${lines.slice(0, count).join("\n")}\n`,
});

let latest: UseA2ui | undefined;

function Host(props: UseA2uiOptions) {
  latest = useA2ui(props);
  return createElement(A2uiSurfaces, { a2ui: latest, className: "host" });
}

afterEach(() => {
  cleanup();
  latest = undefined;
});

describe("useA2ui", () => {
  it("renders the A2UI of streaming assistant messages and sends actions", async () => {
    const onAction = vi.fn();
    const view = render(
      createElement(Host, { messages: [reply(1)], onAction }),
    );
    expect(view.container.querySelector("button")).toBeNull();

    view.rerender(createElement(Host, { messages: [reply(2)], onAction }));
    const button = view.container.querySelector(".host button");
    expect(button?.textContent).toBe("Pick");

    act(() => (button as HTMLButtonElement).click());
    await vi.waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
    expect(onAction.mock.calls[0]?.[0].action.name).toBe("pick");
  });

  it("ignores user messages and keeps surfaces through a StrictMode remount", () => {
    const user: A2uiReply = {
      id: "u1",
      role: "user",
      content: reply(2).content,
    };
    const view = render(
      createElement(
        StrictMode,
        null,
        createElement(Host, { messages: [user, reply(2)] }),
      ),
    );
    expect(view.container.querySelectorAll(".a2ui-surface")).toHaveLength(1);
    expect(latest?.client).toBeDefined();
  });

  it("uses the newest callbacks and gives instructions before mount", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const view = render(
      createElement(Host, { messages: [reply(2)], onAction: first }),
    );
    expect(latest?.instructions).toContain(basicCatalog.id);
    view.rerender(
      createElement(Host, { messages: [reply(2)], onAction: second }),
    );
    act(() => view.container.querySelector("button")?.click());
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).not.toHaveBeenCalled();
  });

  it("disposes the client on unmount", () => {
    const view = render(createElement(Host, { messages: [reply(2)] }));
    const client = latest?.client;
    const dispose = vi.spyOn(client!, "dispose");
    view.unmount();
    expect(dispose).toHaveBeenCalled();
  });
});

describe("A2uiClient", () => {
  it("renders the conversation's A2UI into a div with the given attributes", async () => {
    const onAction = vi.fn();
    const view = render(
      createElement(A2uiClient, {
        messages: [reply(2)],
        onAction,
        className: "surfaces",
        "aria-label": "Agent UI",
      }),
    );
    const host = view.getByLabelText("Agent UI");
    expect(host.className).toBe("surfaces");
    const button = host.querySelector("button");
    expect(button?.textContent).toBe("Pick");
    act(() => button?.click());
    await vi.waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
  });

  it("reports bad A2UI to onError", () => {
    const onError = vi.fn();
    const bad: A2uiReply = {
      id: "m2",
      role: "assistant",
      content: "```a2ui\n{oops\n```",
    };
    render(createElement(A2uiClient, { messages: [bad], onError }));
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "INVALID_JSON" }),
    );
  });
});

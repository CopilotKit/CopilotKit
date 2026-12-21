import { afterEach, describe, expect, it, vi } from "vitest";
import { basicCatalog } from "../catalogs/basic/catalog";
import type { A2uiMessage } from "../types";
import { mountA2ui } from "./mount";

const surface = (id: string): A2uiMessage[] => [
  {
    version: "1.0",
    createSurface: { surfaceId: id, catalogId: basicCatalog.id },
  },
  {
    version: "1.0",
    updateComponents: {
      surfaceId: id,
      components: [
        { id: "root", component: "Column", children: ["name", "go"] },
        {
          id: "name",
          component: "TextField",
          label: "Name",
          value: { "@path": "/name" },
        },
        {
          id: "go",
          component: "Button",
          child: "go-label",
          action: {
            event: { name: "greet", context: { name: { "@path": "/name" } } },
          },
        },
        { id: "go-label", component: "Text", text: "Greet" },
      ],
    },
  },
  {
    version: "1.0",
    updateDataModel: { surfaceId: id, path: "/", value: { name: "Ada" } },
  },
];

const fenced = (messages: unknown[]) =>
  `Sure.\n\`\`\`a2ui\n${messages.map((m) => JSON.stringify(m)).join("\n")}\n\`\`\``;

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
});

describe("mountA2ui", () => {
  it("renders each surface in its own element and sends actions", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const onAction = vi.fn();
    const client = mountA2ui(container, { onAction });
    client.write("r1", fenced(surface("a")));
    client.process(surface("b"));

    expect(container.children).toHaveLength(2);
    expect(container.querySelectorAll("input")[0]?.value).toBe("Ada");
    expect(
      document.head.querySelector("style[data-a2ui-basic-catalog]"),
    ).not.toBeNull();

    container.querySelector("button")?.click();
    await vi.waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
    expect(onAction.mock.calls[0]?.[0]).toMatchObject({
      version: "1.0",
      action: { name: "greet", surfaceId: "a", context: { name: "Ada" } },
    });
    client.dispose();
    expect(container.children).toHaveLength(0);
  });

  it("processes a streaming reply once per line", () => {
    const container = document.createElement("div");
    const client = mountA2ui(container, { styles: false });
    const spy = vi.spyOn(client.processor, "processMessages");
    const text = fenced(surface("a"));
    const partial = text.slice(0, text.indexOf("updateComponents") + 10);
    client.write("r", partial);
    client.write("r", text);
    client.write("r", text);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(document.head.querySelector("style")).toBeNull();
  });

  it("removes a deleted surface and reports bad input", () => {
    const container = document.createElement("div");
    const onError = vi.fn();
    const client = mountA2ui(container, { onError });
    client.process(surface("a"));
    client.process({ version: "1.0", deleteSurface: { surfaceId: "a" } });
    expect(container.children).toHaveLength(0);

    client.write("r", "```a2ui\n{not json\n```");
    client.process({
      version: "1.0",
      updateDataModel: { surfaceId: "nope", path: "/", value: 1 },
    });
    expect(onError.mock.calls.map(([error]) => error.code)).toEqual([
      "INVALID_JSON",
      expect.any(String),
    ]);
  });

  it("teaches the agent the first catalog", () => {
    const client = mountA2ui(document.createElement("div"), { styles: false });
    expect(client.instructions).toContain(basicCatalog.id);
  });
});

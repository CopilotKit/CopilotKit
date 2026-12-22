import { describe, expect, it, vi } from "vitest";
import {
  BASIC_CATALOG_ID,
  BASIC_CATALOG_ID_V09,
  BASIC_CATALOG_ID_V09_ALIAS,
  basicCatalog,
  basicCatalogV09,
} from "../catalogs/basic/catalog";
import type { ActionPayload, SurfaceModel } from "../state/surface-model";
import type { A2uiMessage, ComponentInstance } from "../types";
import { MessageProcessor } from "./message-processor";
import type { MessageProcessorOptions } from "./message-processor";
import type {
  ClientDataModel,
  ErrorMessage,
  OutboundMessage,
} from "./outbound";

function setup(options: Omit<MessageProcessorOptions, "errorHandler"> = {}) {
  const errors: ErrorMessage[] = [];
  const outbound: { message: OutboundMessage; dataModel?: ClientDataModel }[] =
    [];
  const actions: ActionPayload[] = [];
  const processor = new MessageProcessor(
    [basicCatalog, basicCatalogV09],
    (action) => {
      actions.push(action);
    },
    {
      outboundListener: (message, dataModel) => {
        outbound.push({ message, dataModel });
      },
      errorHandler: (error) => {
        errors.push(error);
      },
      ...options,
    },
  );
  return { processor, errors, outbound, actions };
}

/** A message as it arrives from the network: parsed JSON, not yet trusted. */
function fromWire(value: unknown) {
  // react-doctor-disable-next-line react-doctor/no-json-parse-stringify-clone -- the round trip is the point: a message as it arrives over the wire
  return JSON.parse(JSON.stringify(value));
}

function ids(surface: SurfaceModel | undefined) {
  return [...(surface?.componentsModel.keys ?? [])].sort();
}

function createV09(surfaceId = "main", catalogId = BASIC_CATALOG_ID_V09_ALIAS) {
  return {
    version: "v0.9",
    createSurface: { surfaceId, catalogId },
  } satisfies A2uiMessage;
}

function createV10(surfaceId = "main") {
  return {
    version: "1.0",
    createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID },
  } satisfies A2uiMessage;
}

function componentsV10(components: ComponentInstance[], surfaceId = "main") {
  return {
    version: "1.0",
    updateComponents: { surfaceId, components },
  } satisfies A2uiMessage;
}

const action: ActionPayload = {
  name: "submit",
  surfaceId: "main",
  sourceComponentId: "button",
  timestamp: "2026-12-21T00:00:00.000Z",
  context: { email: "ada@example.com" },
};

describe("MessageProcessor v0.9 stream", () => {
  it("creates, fills, updates and deletes a surface", () => {
    const { processor, errors } = setup();
    const deleted: string[] = [];
    processor.onSurfaceDeleted((id) => {
      deleted.push(id);
    });

    processor.processMessages([
      createV09(),
      {
        version: "v0.9",
        updateComponents: {
          surfaceId: "main",
          components: [
            { id: "root", component: "Column", children: ["title", "button"] },
          ],
        },
      },
      {
        version: "v0.9",
        updateComponents: {
          surfaceId: "main",
          components: [
            { id: "title", component: "Text", text: { path: "/user/name" } },
            {
              id: "button",
              component: "Button",
              child: "label",
              action: { event: { name: "submit" } },
            },
            { id: "label", component: "Text", text: "Send" },
          ],
        },
      },
      {
        version: "v0.9",
        updateDataModel: {
          surfaceId: "main",
          path: "/user",
          value: { name: "Ada", nickname: null },
        },
      },
    ]);

    const surface = processor.getSurface("main");
    expect(errors).toEqual([]);
    expect(surface?.catalog.id).toBe(BASIC_CATALOG_ID_V09);
    expect(surface?.version).toBe("v0.9");
    expect(ids(surface)).toEqual(["button", "label", "root", "title"]);
    expect(surface?.componentsModel.get("title")?.properties).toEqual({
      text: { path: "/user/name" },
    });
    expect(surface?.dataModel.get("/user")).toEqual({
      name: "Ada",
      nickname: null,
    });

    processor.processMessages([
      {
        version: "v0.9",
        updateDataModel: { surfaceId: "main", path: "/user/name" },
      },
      { version: "v0.9", deleteSurface: { surfaceId: "main" } },
    ]);

    expect(surface?.dataModel.get("/user")).toEqual({ nickname: null });
    expect(deleted).toEqual(["main"]);
    expect(processor.getSurfaces().size).toBe(0);
  });
});

describe("MessageProcessor v1.0 stream", () => {
  it("creates a surface with inline components, data and metadata", () => {
    const { processor, errors } = setup();
    const created: string[] = [];
    processor.onSurfaceCreated((surface) => {
      created.push(surface.id);
    });

    processor.processMessages({
      version: "1.0",
      createSurface: {
        surfaceId: "main",
        components: [{ id: "root", component: "Column", children: ["title"] }],
        dataModel: { user: { name: "Ada" } },
        metadata: { extensions: { app: { theme: "dark" } } },
      },
    });

    const surface = processor.getSurface("main");
    expect(errors).toEqual([]);
    expect(created).toEqual(["main"]);
    expect(surface?.catalog.id).toBe(BASIC_CATALOG_ID);
    expect(surface?.version).toBe("v1.0");
    expect(surface?.metadata).toEqual({
      extensions: { app: { theme: "dark" } },
    });
    expect(ids(surface)).toEqual(["root"]);
    expect(surface?.dataModel.get("/user/name")).toBe("Ada");
  });

  it("applies chunked components, data writes and deletes, then deletes the surface", () => {
    const { processor, errors } = setup();
    processor.processMessages([
      createV10(),
      componentsV10([{ id: "root", component: "Column", children: ["title"] }]),
      componentsV10([
        {
          id: "title",
          component: "Text",
          text: { "@path": "/title" },
          "@metadata": { extensions: { note: "x" } },
        },
      ]),
      {
        version: "1.0",
        updateDataModel: { surfaceId: "main", path: "/title", value: "Hi" },
      },
    ]);

    const surface = processor.getSurface("main");
    const title = surface?.componentsModel.get("title");
    expect(errors).toEqual([]);
    expect(title?.properties).toEqual({ text: { "@path": "/title" } });
    expect(title?.metadata).toEqual({ extensions: { note: "x" } });
    expect(surface?.dataModel.get("/title")).toBe("Hi");

    processor.processMessages([
      {
        version: "1.0",
        updateDataModel: { surfaceId: "main", path: "/title", value: null },
      },
    ]);
    expect(surface?.dataModel.get("/")).toEqual({});

    processor.processMessages({
      version: "1.0",
      deleteSurface: { surfaceId: "main" },
    });
    expect(processor.getSurface("main")).toBeUndefined();
  });

  it("replaces a component whose type changes", () => {
    const { processor } = setup();
    processor.processMessages([
      createV10(),
      componentsV10([{ id: "root", component: "Text", text: "a" }]),
    ]);
    const before = processor.getSurface("main")?.componentsModel.get("root");

    processor.processMessages(
      componentsV10([{ id: "root", component: "Divider" }]),
    );

    const after = processor.getSurface("main")?.componentsModel.get("root");
    expect(after?.type).toBe("Divider");
    expect(after).not.toBe(before);
  });
});

describe("MessageProcessor payload forms", () => {
  const messages = [
    createV10(),
    componentsV10([{ id: "root", component: "Text", text: "Hi" }]),
  ];

  it.each([
    ["an array", messages],
    ["a { messages } wrapper", { messages }],
  ])("processes %s", (_, payload) => {
    const { processor } = setup();
    processor.processMessages(payload);
    expect(ids(processor.getSurface("main"))).toEqual(["root"]);
  });

  it("processes single messages one at a time", () => {
    const { processor } = setup();
    for (const message of messages) processor.processMessages(message);
    expect(ids(processor.getSurface("main"))).toEqual(["root"]);
  });
});

describe("MessageProcessor catalogs", () => {
  it("maps the v0.9 basic catalog alias and the full id to the same catalog", () => {
    const { processor } = setup();
    processor.processMessages([
      createV09("a", BASIC_CATALOG_ID_V09_ALIAS),
      createV09("b", BASIC_CATALOG_ID_V09),
    ]);
    expect(processor.getSurface("a")?.catalog).toBe(basicCatalogV09);
    expect(processor.getSurface("b")?.catalog).toBe(basicCatalogV09);
  });

  it("reports an unknown catalog and creates no surface", () => {
    const { processor, errors } = setup();
    processor.processMessages(
      createV09("main", "https://example.com/nope.json"),
    );
    expect(processor.getSurface("main")).toBeUndefined();
    expect(errors).toEqual([
      {
        version: "v0.9",
        error: {
          code: "CATALOG_NOT_FOUND",
          surfaceId: "main",
          path: "/catalogId",
          message: "Catalog not found: https://example.com/nope.json",
        },
      },
    ]);
  });

  it("refuses a second catalog with the same id", () => {
    const { processor } = setup();
    expect(() => processor.addCatalog(basicCatalog)).toThrow(
      `Catalog already registered: ${BASIC_CATALOG_ID}`,
    );
  });

  it("lists the catalogs per protocol version", () => {
    const { processor } = setup();
    const catalogIds = [BASIC_CATALOG_ID, BASIC_CATALOG_ID_V09];
    expect(processor.getClientCapabilities()).toEqual({
      "v0.9": { supportedCatalogIds: catalogIds },
    });
    expect(
      processor.getClientCapabilities({ versions: ["v0.9", "v1.0"] }),
    ).toEqual({
      "v0.9": { supportedCatalogIds: catalogIds },
      "1.0": { supportedCatalogIds: catalogIds },
    });
  });
});

describe("MessageProcessor validation", () => {
  it("reports an invalid component and keeps its valid siblings", () => {
    const { processor, errors } = setup();
    const surfaceErrors: string[] = [];
    processor.processMessages(createV10());
    processor.getSurface("main")?.onError.subscribe((error) => {
      surfaceErrors.push(error.code);
    });

    processor.processMessages(
      componentsV10([
        { id: "root", component: "Column", children: ["good", "bad"] },
        { id: "good", component: "Text", text: "ok" },
        { id: "bad", component: "Text", text: 42 },
        { id: "alien", component: "Spaceship" },
      ]),
    );

    expect(ids(processor.getSurface("main"))).toEqual(["good", "root"]);
    expect(errors.map(({ error }) => [error.code, error.path])).toEqual([
      ["VALIDATION_FAILED", "/components/2/text"],
      ["VALIDATION_FAILED", "/components/3"],
    ]);
    expect(surfaceErrors).toEqual(["VALIDATION_FAILED", "VALIDATION_FAILED"]);
  });

  it("rejects the whole update in strict mode when one component is invalid", () => {
    const { processor, errors } = setup({ strict: true });
    processor.processMessages([
      createV10(),
      componentsV10([
        { id: "root", component: "Text", text: "ok" },
        { id: "bad", component: "Text" },
      ]),
    ]);
    expect(ids(processor.getSurface("main"))).toEqual([]);
    expect(errors.map(({ error }) => error.path)).toEqual([
      "/components/1/text",
    ]);
  });

  it("requires the root in strict mode", () => {
    const { processor, errors } = setup({ strict: true });
    processor.processMessages([
      createV10(),
      componentsV10([{ id: "title", component: "Text", text: "ok" }]),
    ]);
    expect(ids(processor.getSurface("main"))).toEqual([]);
    expect(errors.map(({ error }) => error.code)).toEqual(["INTEGRITY_ERROR"]);
  });

  it("rejects an update that closes a cycle and keeps the earlier tree", () => {
    const { processor, errors } = setup();
    processor.processMessages([
      createV10(),
      componentsV10([{ id: "root", component: "Column", children: ["a"] }]),
    ]);

    processor.processMessages(
      componentsV10([{ id: "a", component: "Column", children: ["root"] }]),
    );

    expect(ids(processor.getSurface("main"))).toEqual(["root"]);
    expect(errors.map(({ error }) => error.code)).toEqual([
      "RECURSION_LIMIT_EXCEEDED",
    ]);
  });

  it("reports a message for an unknown surface", () => {
    const { processor, errors } = setup();
    processor.processMessages(
      componentsV10([{ id: "root", component: "Text", text: "x" }], "ghost"),
    );
    expect(errors).toEqual([
      {
        version: "1.0",
        error: {
          code: "INTEGRITY_ERROR",
          surfaceId: "ghost",
          message: "Surface not found for message: ghost",
        },
      },
    ]);
  });

  it("reports a second createSurface for the same id", () => {
    const { processor, errors } = setup();
    processor.processMessages([createV10(), createV10()]);
    expect(errors.map(({ error }) => error.message)).toEqual([
      "Surface main already exists.",
    ]);
  });

  it("keeps processing a batch after a malformed message", () => {
    const { processor, errors } = setup();
    const groupErrors: string[] = [];
    processor.model.onError.subscribe((error) => {
      groupErrors.push(error.code);
    });

    processor.processMessages(
      fromWire([
        { version: "2.0", createSurface: { surfaceId: "x" } },
        {
          version: "1.0",
          createSurface: { surfaceId: "a" },
          deleteSurface: { surfaceId: "a" },
        },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "a",
            components: [
              { id: "root", component: "Text" },
              { id: "root", component: "Text" },
            ],
          },
        },
        { version: "1.0", updateDataModel: { surfaceId: "a", path: "/x" } },
        createV10(),
      ]),
    );

    expect(processor.getSurface("main")).toBeDefined();
    expect(errors.map(({ error }) => error.path)).toEqual([
      "/version",
      "/",
      "/components/1/id",
      "/value",
    ]);
    expect(groupErrors).toEqual([
      "VALIDATION_FAILED",
      "VALIDATION_FAILED",
      "VALIDATION_FAILED",
      "VALIDATION_FAILED",
    ]);
  });

  it("reports a data path that cannot be written", () => {
    const { processor, errors } = setup();
    processor.processMessages([
      createV10(),
      {
        version: "1.0",
        updateDataModel: { surfaceId: "main", path: "/n", value: 1 },
      },
      {
        version: "1.0",
        updateDataModel: { surfaceId: "main", path: "/n/deeper", value: 2 },
      },
    ]);
    expect(errors.map(({ error }) => [error.code, error.surfaceId])).toEqual([
      ["DATA_ERROR", "main"],
    ]);
  });
});

describe("MessageProcessor actions", () => {
  it.each([
    [createV09(), "v0.9"],
    [createV10(), "1.0"],
  ] as const)(
    "sends an action in the surface's wire version",
    (create, version) => {
      const { processor, actions, outbound } = setup();
      processor.processMessages(create);

      void processor.getSurface("main")?.dispatchAction({
        ...action,
        userMessage: "Sent the form",
      });

      expect(actions).toEqual([{ ...action, userMessage: "Sent the form" }]);
      expect(outbound).toEqual([
        {
          message: {
            version,
            action: { ...action, userMessage: "Sent the form" },
          },
          dataModel: undefined,
        },
      ]);
    },
  );

  it("sends the data model of surfaces created with sendDataModel", () => {
    const { processor, outbound } = setup();
    processor.processMessages([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "main",
          catalogId: BASIC_CATALOG_ID,
          sendDataModel: true,
          dataModel: { email: "ada@example.com" },
        },
      },
      createV10("quiet"),
    ]);

    void processor.getSurface("main")?.dispatchAction(action);

    const expected: ClientDataModel = {
      version: "1.0",
      surfaces: { main: { email: "ada@example.com" } },
    };
    expect(outbound[0]?.dataModel).toEqual(expected);
    expect(processor.getClientDataModel()).toEqual(expected);
  });

  it("sends processing errors to the outbound listener", () => {
    const { processor, outbound } = setup();
    processor.processMessages({
      version: "v0.9",
      deleteSurface: { surfaceId: "ghost" },
    });
    expect(outbound.map(({ message }) => message)).toEqual([
      {
        version: "v0.9",
        error: {
          code: "INTEGRITY_ERROR",
          surfaceId: "ghost",
          message: "Surface not found for message: ghost",
        },
      },
    ]);
  });

  it("stops sending after dispose", () => {
    const { processor, outbound } = setup();
    processor.processMessages(createV10());
    const surface = processor.getSurface("main");
    processor.dispose();
    void surface?.dispatchAction(action);
    expect(outbound).toEqual([]);
    expect(processor.getSurfaces().size).toBe(0);
  });

  it("keeps processing when a listener throws", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { processor } = setup({
      outboundListener: () => {
        throw new Error("transport down");
      },
    });
    processor.processMessages(
      fromWire([
        { version: "1.0", deleteSurface: { surfaceId: "ghost" } },
        createV10(),
      ]),
    );
    expect(processor.getSurface("main")).toBeDefined();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

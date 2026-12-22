import { describe, expect, it } from "vitest";
import { z } from "zod";
import { COPILOTKIT_UI_ENVELOPE_FORMAT } from "@copilotkit/shared";
import { createGenerativeUI } from "@copilotkit/shared/generative-ui";
import { createGenerativeUIDispatcher } from "../dispatcher";
import { buildGenerativeUIEnvelope, envelopeOptionsFor } from "../manifest";
import type { GenerativeUITransportConfig } from "../manifest";
import { GenerativeUISurfaceManager } from "../surface-manager";

const Noop = () => null;
const ui = createGenerativeUI({
  id: "app",
  components: {
    Button: { component: Noop, props: z.object({ label: z.string() }) },
  },
});

function engine() {
  const manager = new GenerativeUISurfaceManager(ui);
  const dispatcher = createGenerativeUIDispatcher({
    getDeclared: () => ui.functions,
  });
  return { ui, manager, dispatcher };
}

function envelopeFor(config: GenerativeUITransportConfig) {
  return buildGenerativeUIEnvelope(engine(), "t1", envelopeOptionsFor(config));
}

describe("includeCatalog", () => {
  describe("envelopeOptionsFor", () => {
    it("sends the catalog on the tool transport by default", () => {
      expect(envelopeOptionsFor({})).toEqual({
        transport: "tool",
        includeCatalog: true,
        contextSent: false,
      });
      expect(envelopeOptionsFor({ transport: "tool" }).includeCatalog).toBe(
        true,
      );
    });

    it("turns the catalog off on the tool transport", () => {
      expect(envelopeOptionsFor({ includeCatalog: false })).toEqual({
        transport: "tool",
        includeCatalog: false,
        contextSent: false,
      });
    });

    it("sends the catalog and the context on the markdown transport by default, and each turns off", () => {
      expect(envelopeOptionsFor({ transport: "markdown" })).toEqual({
        transport: "markdown",
        includeCatalog: true,
        contextSent: true,
      });
      expect(
        envelopeOptionsFor({
          transport: "markdown",
          includeCatalog: false,
          sendContext: false,
        }),
      ).toEqual({
        transport: "markdown",
        includeCatalog: false,
        contextSent: false,
      });
    });

    it("keeps the catalog on the tool transport for includeCatalog: true", () => {
      expect(
        envelopeOptionsFor({ transport: "tool", includeCatalog: true })
          .includeCatalog,
      ).toBe(true);
    });
  });

  describe("the envelope of a tool-transport run", () => {
    it("has the component schemas by default", () => {
      const catalog = envelopeFor({ transport: "tool" })["1.0"]
        .inlineCatalogs?.[0];

      expect(Object.keys(catalog?.components ?? {})).toEqual(["Button"]);
    });

    it("leaves out only the component schemas with includeCatalog: false", () => {
      const envelope = envelopeFor({
        transport: "tool",
        includeCatalog: false,
      });

      expect(envelope["1.0"].supportedCatalogIds).toEqual(["app"]);
      const catalog = envelope["1.0"].inlineCatalogs?.[0];
      expect(catalog).toStrictEqual({
        catalogId: "app",
        protocolVersion: "1.0",
        functions: expect.any(Object),
      });
      expect(catalog && "components" in catalog).toBe(false);
      // The runtime routes and validates with the extensions: they stay.
      expect(envelope.metadata.extensions).toStrictEqual({
        copilotkit_format: COPILOTKIT_UI_ENVELOPE_FORMAT,
        copilotkit_transport: "tool",
        copilotkit_targets: [{ id: "chat", kind: "chat" }],
        copilotkit_surfaces: {},
        copilotkit_contextSent: false,
      });
    });
  });

  describe("the envelope of a markdown-transport run", () => {
    it("leaves out the component schemas and keeps the guide", () => {
      const catalog = envelopeFor({
        transport: "markdown",
        includeCatalog: false,
      })["1.0"].inlineCatalogs?.[0];

      expect(catalog && "components" in catalog).toBe(false);
      expect(catalog?.instructions).toContain("```a2ui");
    });
  });
});

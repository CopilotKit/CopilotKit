import { describe, expect, it } from "vitest";
import {
  readCopilotKitUIEnvelope,
  readCopilotKitUIRenderer,
} from "../a2ui-envelope";

/** `forwardedProps` with a valid envelope, plus `extra` in its extensions. */
function forwardedPropsWith(extra: Record<string, unknown>) {
  return {
    copilotkit: {
      ui: {
        "1.0": { supportedCatalogIds: ["acme/app@1"] },
        metadata: {
          extensions: {
            copilotkit_format: 3,
            copilotkit_transport: "tool",
            copilotkit_targets: [],
            copilotkit_surfaces: {},
            copilotkit_contextSent: false,
            ...extra,
          },
        },
      },
    },
  };
}

describe("copilotkit_renderer", () => {
  it("is optional: an envelope without it is valid and has no renderer", () => {
    const props = forwardedPropsWith({});
    expect(readCopilotKitUIEnvelope(props)).toBeDefined();
    expect(readCopilotKitUIRenderer(props)).toBeUndefined();
  });

  it("reads a2ui from a valid envelope", () => {
    const props = forwardedPropsWith({ copilotkit_renderer: "a2ui" });
    expect(
      readCopilotKitUIEnvelope(props)?.metadata.extensions.copilotkit_renderer,
    ).toBe("a2ui");
    expect(readCopilotKitUIRenderer(props)).toBe("a2ui");
  });

  it.each(["standard-ui", "", null, true])(
    "makes the envelope invalid when it is %j",
    (value) => {
      const props = forwardedPropsWith({ copilotkit_renderer: value });
      expect(readCopilotKitUIEnvelope(props)).toBeUndefined();
      expect(readCopilotKitUIRenderer(props)).toBeUndefined();
    },
  );

  it("has no renderer when there is no envelope", () => {
    expect(readCopilotKitUIRenderer(undefined)).toBeUndefined();
    expect(readCopilotKitUIRenderer({ copilotkit: {} })).toBeUndefined();
  });
});

import { render, waitFor } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import type { AttachmentsConfig } from "@copilotkit/shared";
import Harness from "./attachments-drag-harness.svelte";

const inlineUpload = async (file: File) => ({
  type: "data" as const,
  value: "dGVzdA==",
  mimeType: file.type,
});

const enabled: AttachmentsConfig = { enabled: true, onUpload: inlineUpload };
const disabled: AttachmentsConfig = { enabled: false, onUpload: inlineUpload };

const free = { claimed: false, bubbled: true };
const claimed = { claimed: true, bubbled: false };

const textOnly: (string[] | null)[] = [
  ["text/plain"],
  ["text/uri-list", "text/plain"],
  ["text/html", "text/plain"],
  [],
  null,
];

function drag(type: string, types: string[] | null, files: File[] = []) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: types && { types, files },
  });
  return event;
}

function setup(config: AttachmentsConfig) {
  const view = render(Harness, { props: { config } });
  const zone = view.getByTestId("zone");
  const state = () => JSON.parse(view.getByTestId("state").textContent!);
  const fire = (event: Event) => {
    let bubbled = false;
    const listen = () => (bubbled = true);
    document.addEventListener(event.type, listen);
    zone.dispatchEvent(event);
    document.removeEventListener(event.type, listen);
    return { claimed: event.defaultPrevented, bubbled };
  };
  return { fire, state };
}

describe("createAttachments drag and drop", () => {
  it.each(
    [enabled, disabled].flatMap((config) =>
      textOnly.map((types) => [config.enabled, types, config] as const),
    ),
  )(
    "leaves a drag to the browser (enabled %s, types %j)",
    async (_, types, config) => {
      const { fire, state } = setup(config);

      expect(fire(drag("dragover", types))).toEqual(free);
      expect(fire(drag("dragleave", types))).toEqual(free);
      expect(fire(drag("drop", types))).toEqual(free);
      await waitFor(() =>
        expect(state()).toEqual({ dragOver: false, filenames: [] }),
      );
    },
  );

  it.each([[["Files"]], [["text/uri-list", "Files"]]])(
    "opens and closes the drop zone for a %j drag",
    async (types) => {
      const { fire, state } = setup(enabled);

      expect(fire(drag("dragover", types))).toEqual(claimed);
      await waitFor(() => expect(state().dragOver).toBe(true));

      expect(fire(drag("dragleave", types))).toEqual(claimed);
      await waitFor(() => expect(state().dragOver).toBe(false));
    },
  );

  it("takes a file drop and closes the drop zone", async () => {
    const { fire, state } = setup(enabled);
    const file = new File(["x"], "file.png", { type: "image/png" });

    fire(drag("dragover", ["Files"]));
    await waitFor(() => expect(state().dragOver).toBe(true));

    expect(fire(drag("drop", ["Files"], [file]))).toEqual(claimed);
    await waitFor(() =>
      expect(state()).toEqual({ dragOver: false, filenames: ["file.png"] }),
    );
  });

  it("keeps the drop zone closed for a file drag while attachments are off", async () => {
    const { fire, state } = setup(disabled);
    const file = new File(["x"], "file.png", { type: "image/png" });

    expect(fire(drag("dragover", ["Files"]))).toEqual(free);
    expect(fire(drag("drop", ["Files"], [file]))).toEqual(claimed);
    await waitFor(() =>
      expect(state()).toEqual({ dragOver: false, filenames: [] }),
    );
  });
});

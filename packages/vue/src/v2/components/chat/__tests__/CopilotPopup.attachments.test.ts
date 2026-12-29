import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/vue";
import type { BaseEvent } from "@ag-ui/client";
import type { Observable } from "rxjs";
import { EMPTY } from "rxjs";
import CopilotPopup from "../CopilotPopup.vue";
import CopilotSidebar from "../CopilotSidebar.vue";
import {
  MockStepwiseAgent,
  renderWithCopilotKit,
} from "../../../__tests__/utils/test-helpers";

class NoopAgent extends MockStepwiseAgent {
  run(): Observable<BaseEvent> {
    return EMPTY;
  }

  connect(): Observable<BaseEvent> {
    return EMPTY;
  }
}

function createFile(name: string, size: number, type: string): File {
  return new File([new Uint8Array(size)], name, { type });
}

const attachmentsConfig = {
  enabled: true,
  onUpload: async () => ({
    type: "url" as const,
    value: "https://example.com/report.pdf",
    mimeType: "application/pdf",
  }),
};

function renderPopup(props = "") {
  return renderWithCopilotKit({
    agent: new NoopAgent(),
    children: {
      components: { CopilotPopup },
      data() {
        return { attachments: attachmentsConfig };
      },
      template: `
        <div style="height: 400px;">
          <CopilotPopup ${props} :attachments="attachments" />
        </div>
      `,
    },
  });
}

function renderSidebar(props = "") {
  return renderWithCopilotKit({
    agent: new NoopAgent(),
    children: {
      components: { CopilotSidebar },
      data() {
        return { attachments: attachmentsConfig };
      },
      template: `
        <div style="height: 400px;">
          <CopilotSidebar ${props} :attachments="attachments" />
        </div>
      `,
    },
  });
}

async function dropFiles(container: HTMLElement, files: File[]) {
  const dropTarget = container.querySelector(
    '[data-testid="copilot-chat-view"]',
  );
  if (!dropTarget) {
    throw new Error("Could not find the chat view drop target");
  }

  await fireEvent.dragOver(dropTarget, {
    dataTransfer: { files, types: ["Files"] },
  });
  await fireEvent.drop(dropTarget, {
    dataTransfer: { files, types: ["Files"] },
  });
}

describe("CopilotPopup attachments", () => {  it("renders attachment cards for files picked through the input", async () => {
    const { container } = renderPopup(':welcome-screen="false"');

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement | null;
    expect(fileInput).not.toBeNull();

    const file = createFile("report.pdf", 128, "application/pdf");
    Object.defineProperty(fileInput, "files", {
      value: [file],
      configurable: true,
    });
    await fireEvent.change(fileInput as HTMLInputElement);

    await waitFor(() => {
      expect(screen.getByTestId("copilot-chat-attachment-queue")).toBeTruthy();
    });
    expect(screen.getAllByTestId("copilot-chat-attachment-item")).toHaveLength(
      1,
    );
  });

  it("keeps the queue visible when a custom input slot replaces the default input", async () => {
    const { container } = renderWithCopilotKit({
      agent: new NoopAgent(),
      children: {
        components: { CopilotPopup },
        data() {
          return { attachments: attachmentsConfig };
        },
        template: `
          <div style="height: 400px;">
            <CopilotPopup :attachments="attachments">
              <template #input>
                <div data-testid="custom-welcome-input">custom input</div>
              </template>
            </CopilotPopup>
          </div>
        `,
      },
    });

    expect(screen.getByTestId("custom-welcome-input")).toBeTruthy();

    await dropFiles(container, [
      createFile("report.pdf", 128, "application/pdf"),
    ]);
    await waitFor(() => {
      expect(screen.getAllByTestId("copilot-chat-attachment-item")).toHaveLength(
        1,
      );
    });
  });

  it("shows the drop overlay and accepts dropped files", async () => {
    const { container } = renderPopup(':welcome-screen="false"');

    const dropTarget = container.querySelector(
      '[data-testid="copilot-chat-view"]',
    );
    if (!dropTarget) {
      throw new Error("Could not find the chat view drop target");
    }

    await fireEvent.dragOver(dropTarget, {
      dataTransfer: { files: [], types: ["Files"] },
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("copilot-chat-drop-overlay"),
      ).toBeTruthy();
    });

    await dropFiles(container, [createFile("report.pdf", 128, "application/pdf")]);
    await waitFor(() => {
      expect(screen.getAllByTestId("copilot-chat-attachment-item")).toHaveLength(
        1,
      );
    });
  });

  it("removes a queued attachment from the popup", async () => {
    const { container } = renderPopup();

    await dropFiles(container, [
      createFile("report.pdf", 128, "application/pdf"),
    ]);
    await waitFor(() => {
      expect(screen.getAllByTestId("copilot-chat-attachment-item")).toHaveLength(
        1,
      );
    });

    const queue = screen.getByTestId("copilot-chat-attachment-queue");
    const removeButton = queue.querySelector("button[aria-label]");
    expect(removeButton).not.toBeNull();
    await fireEvent.click(removeButton as HTMLButtonElement);

    await waitFor(() => {
      expect(screen.queryByTestId("copilot-chat-attachment-queue")).toBeNull();
    });
  });
});

describe("CopilotSidebar attachments", () => {
  it("renders attachment cards for files picked through the input", async () => {
    const { container } = renderSidebar(':welcome-screen="false"');

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement | null;
    expect(fileInput).not.toBeNull();

    const file = createFile("report.pdf", 128, "application/pdf");
    Object.defineProperty(fileInput, "files", {
      value: [file],
      configurable: true,
    });
    await fireEvent.change(fileInput as HTMLInputElement);

    await waitFor(() => {
      expect(screen.getByTestId("copilot-chat-attachment-queue")).toBeTruthy();
    });
    expect(screen.getAllByTestId("copilot-chat-attachment-item")).toHaveLength(
      1,
    );
  });
});

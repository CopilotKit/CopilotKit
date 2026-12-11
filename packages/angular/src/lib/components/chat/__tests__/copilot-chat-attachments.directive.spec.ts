import { Component, Injectable, signal } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { By } from "@angular/platform-browser";
import type { AttachmentsConfig } from "@copilotkit/shared";
import { describe, expect, it, vi } from "vitest";

import { ChatState } from "../../../chat-state";
import { CopilotChatAttachmentsDirective } from "../copilot-chat-attachments.directive";

@Injectable()
class ChatStateStub extends ChatState {
  override readonly inputValue = signal("");
  override submitInput(): void {}
  override changeInput(): void {}
}

/** An upload that resolves to an inline data source, for tests that only care about the drop. */
const inlineUpload = async (file: File) => ({
  type: "data" as const,
  value: "dGVzdA==",
  mimeType: file.type,
});

/** The part of a drag event the handlers read. */
function dragEvent(types: string[], files: File[] = []) {
  return {
    dataTransfer: { types, files },
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as DragEvent;
}

@Component({
  imports: [CopilotChatAttachmentsDirective],
  template: `
    <div copilotChatAttachments [config]="config"></div>
  `,
})
class Host {
  config: AttachmentsConfig = { enabled: true, onUpload: inlineUpload };
}

function setup(
  config: AttachmentsConfig = { enabled: true, onUpload: inlineUpload },
) {
  TestBed.configureTestingModule({
    imports: [Host],
    providers: [{ provide: ChatState, useClass: ChatStateStub }],
  });
  const fixture = TestBed.createComponent(Host);
  fixture.componentInstance.config = config;
  fixture.detectChanges();
  const directive = fixture.debugElement
    .query(By.directive(CopilotChatAttachmentsDirective))
    .injector.get(CopilotChatAttachmentsDirective);
  const chat = TestBed.inject(ChatState);
  return { directive, chat };
}

describe("CopilotChatAttachmentsDirective drag and drop", () => {
  it("opens the drop zone for a drag that carries files", () => {
    const { directive, chat } = setup();
    const over = dragEvent(["Files"]);

    directive.onDragOver(over);

    expect(chat.dragOver()).toBe(true);
    expect(over.preventDefault).toHaveBeenCalled();
  });

  it("leaves a text drag to the browser", () => {
    const { directive, chat } = setup();
    const over = dragEvent(["text/plain"]);

    directive.onDragOver(over);

    expect(chat.dragOver()).toBe(false);
    expect(over.preventDefault).not.toHaveBeenCalled();
    expect(over.stopPropagation).not.toHaveBeenCalled();
  });

  it("does not take a text drop", async () => {
    const { directive, chat } = setup();
    const drop = dragEvent(["text/plain"]);

    await directive.onDrop(drop);

    expect(drop.preventDefault).not.toHaveBeenCalled();
    expect(chat.attachments()).toEqual([]);
  });

  it("closes the drop zone when that drag leaves", () => {
    const { directive, chat } = setup();

    directive.onDragOver(dragEvent(["Files"]));
    expect(chat.dragOver()).toBe(true);

    directive.onDragLeave(dragEvent(["Files"]));

    expect(chat.dragOver()).toBe(false);
  });

  it("takes a file drop and closes the drop zone", async () => {
    const { directive, chat } = setup();

    directive.onDragOver(dragEvent(["Files"]));
    expect(chat.dragOver()).toBe(true);

    const drop = dragEvent(
      ["Files"],
      [new File(["x"], "file.png", { type: "image/png" })],
    );
    await directive.onDrop(drop);

    expect(drop.preventDefault).toHaveBeenCalled();
    expect(chat.dragOver()).toBe(false);
    expect(chat.attachments().map((a) => a.filename)).toEqual(["file.png"]);
  });
});

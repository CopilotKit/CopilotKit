import type { CopilotChatViewProps } from "./types";

type AttachmentViewSource = Pick<
  CopilotChatViewProps,
  | "attachments"
  | "dragOver"
  | "onRemoveAttachment"
  | "onDragOver"
  | "onDragLeave"
  | "onDrop"
>;

/**
 * Attachment state the chat view needs to render the queued files, the drop
 * overlay and the per-file remove button.
 *
 * The popup and sidebar shells rebuild the chat view's props from its slot
 * props instead of spreading them, so the queue state has to travel next to
 * the event handlers. Without it a picked or dropped file is accepted by the
 * outer chat but never rendered inside the popup or sidebar.
 */
export function attachmentViewBindings(source: AttachmentViewSource) {
  return {
    attachments: source.attachments,
    dragOver: source.dragOver,
    ...(source.onRemoveAttachment
      ? { onRemoveAttachment: source.onRemoveAttachment }
      : {}),
    ...(source.onDragOver ? { onDragOver: source.onDragOver } : {}),
    ...(source.onDragLeave ? { onDragLeave: source.onDragLeave } : {}),
    ...(source.onDrop ? { onDrop: source.onDrop } : {}),
  };
}

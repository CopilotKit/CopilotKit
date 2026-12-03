import type { UserMessage } from "@ag-ui/core";
import type {
  AudioInputPart,
  DocumentInputPart,
  ImageInputPart,
  VideoInputPart,
} from "@copilotkit/shared";

export type MediaPart =
  | ImageInputPart
  | AudioInputPart
  | VideoInputPart
  | DocumentInputPart;

/**
 * Keeps only the non-text parts of a user message. Mirrors the React package so
 * sent images, audio, video and documents render above the message bubble
 * instead of being dropped.
 */
export function getMediaParts(content: UserMessage["content"]): MediaPart[] {
  if (!content || typeof content === "string") return [];
  return content.filter(
    (part): part is MediaPart =>
      part.type === "image" ||
      part.type === "audio" ||
      part.type === "video" ||
      part.type === "document",
  );
}

export function getMediaPartFilename(part: MediaPart): string | undefined {
  const filename = part.metadata?.filename;
  return typeof filename === "string" ? filename : undefined;
}

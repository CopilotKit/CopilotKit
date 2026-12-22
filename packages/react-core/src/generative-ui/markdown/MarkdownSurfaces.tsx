import React, { useContext, useInsertionEffect, useMemo } from "react";
import type { ComponentType } from "react";
import { splitA2UIMarkdown } from "@copilotkit/core";
import {
  getMarkdownSurfaceSource,
  ɵsplitMessageFences,
} from "@copilotkit/core/generative-ui";
import {
  GENERATIVE_UI_CHAT_TARGET,
  GENERATIVE_UI_ROOT_ID,
} from "@copilotkit/shared";
import { useCopilotChatConfiguration } from "../../providers/CopilotChatConfigurationProvider";
import { GenerativeUIChatSlotContext } from "../chat";
import type { GenerativeUIChatSurfaceProps } from "../chat";
import { useManagerVersion } from "../hooks";
import { useRequiredGenerativeUIRuntime } from "../runtime-context";
import type { GenerativeUIRuntime } from "../runtime-context";
import { SurfaceView } from "../SurfaceView";
import type { DefaultMarkdownRendererProps } from "../../providers/MarkdownRendererContext";
import { ProviderMarkdown } from "./ProviderMarkdown";

/** Config for the built-in markdown renderer, plus `className`. */
type MarkdownProps = DefaultMarkdownRendererProps;

const FADE_STYLE_ID = "a2ui-markdown-fade";
/**
 * Components fade in as they stream: each element that appears under a
 * markdown surface runs the keyframes once on mount. React keeps the keys
 * stable per component id, so an element that is already there never
 * animates again. SVG internals are left out: a chart library re-creates
 * its nodes on each render, and a fade on each of them would read as the
 * chart flashing whenever a sibling arrives. The fade runs under reduced
 * motion too, because it moves nothing.
 */
const FADE_CSS = [
  // Opacity only, so it also runs when the user asks for reduced motion:
  // that setting is about movement, and a short fade is not movement.
  // The keyframes give only the start, so each element fades to its own
  // opacity (a disabled control to its dimmed one), and no fill holds the
  // end: a finished fade must not pin opacity, or an element that hides
  // itself with opacity (the map's zoom hint) stays visible forever.
  "@keyframes a2ui-fade-in{from{opacity:0}}",
  "[data-a2ui-markdown-surface] .a2ui-surface *:not(svg):not(svg *){animation:a2ui-fade-in .35s ease-out backwards}",
].join("\n");

// There is no document on the server, so nothing is added there.
const noEffect: typeof useInsertionEffect = () => {};
const useInjectEffect =
  typeof document === "undefined" ? noEffect : useInsertionEffect;

function useFadeStyles() {
  useInjectEffect(() => {
    if (document.getElementById(FADE_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = FADE_STYLE_ID;
    style.textContent = FADE_CSS;
    document.head.appendChild(style);
  }, []);
}

/**
 * The default wrapper of a chat surface in the markdown transport. It draws
 * no box: a surface sits in the flow of the reply like a paragraph, and a
 * Card draws its own box when it is interactive. Nothing shows while the
 * surface streams. A rejected operation gets one line.
 */
export function DefaultMarkdownChatSurface({
  surfaceId,
  error,
  children,
}: GenerativeUIChatSurfaceProps) {
  useFadeStyles();
  return (
    <div
      data-generative-ui-chat-surface={surfaceId}
      data-a2ui-markdown-surface={surfaceId}
      className="cpk-markdown-chat-surface"
    >
      {children}
      {error && (
        <div role="alert" className="cpk-markdown-chat-surface-error">
          Part of this UI couldn't be shown.
        </div>
      )}
    </div>
  );
}

export type MarkdownSurfacesProps = MarkdownProps & {
  /** The text of the assistant message, complete or still streaming. */
  content: string;
  /** The id of the message. The fences of the message are found by it. */
  messageId: string;
  /** Whether the message is still streaming. Only its last prose shows the caret. */
  isStreaming?: boolean;
};

/**
 * One chat surface in the chat wrapper. Nothing renders until the surface
 * has its root component, so a half-streamed fence shows no empty card. A
 * surface of another target renders nothing here: `GenerativeUISurface`
 * renders it.
 */
function ChatSurface({
  runtime,
  threadId,
  surfaceId,
  Wrapper,
}: {
  runtime: GenerativeUIRuntime;
  threadId: string;
  surfaceId: string;
  Wrapper: ComponentType<GenerativeUIChatSurfaceProps>;
}) {
  // A surface whose createSurface was rejected shows only the error.
  const surface =
    runtime.manager.getSurface(threadId, surfaceId) ??
    runtime.manager.getFailedSurface(threadId, surfaceId);
  const root = surface?.model.componentsModel.get(GENERATIVE_UI_ROOT_ID);
  if (!surface || (!root && !surface.failed)) return null;
  if (surface.target !== GENERATIVE_UI_CHAT_TARGET) return null;
  const rejected = [...surface.serverRejected, ...surface.clientRejected];
  const error = rejected.length
    ? new Error(`${rejected.length} UI update(s) could not be shown`, {
        cause: rejected,
      })
    : undefined;
  return (
    <Wrapper
      surfaceId={surfaceId}
      isStreaming={surface.status === "streaming"}
      error={error}
      rejected={rejected}
    >
      {surface.failed ? null : <SurfaceView surface={surface} />}
    </Wrapper>
  );
}

/** One part of a message: prose, or the surface of a fence. */
type MessagePart =
  | { kind: "markdown"; key: string; text: string }
  | { kind: "surface"; surfaceId: string };

/**
 * The parts of a message whose surfaces the runtime made: each UI fence is
 * one surface, found by the id that `ɵsplitMessageFences` gives it.
 */
function runtimeFenceParts(content: string, messageId: string) {
  return ɵsplitMessageFences(content, messageId).map<MessagePart>(
    (part, index) =>
      part.kind === "markdown"
        ? { kind: "markdown", key: `md-${index}`, text: part.text }
        : { kind: "surface", surfaceId: part.surfaceId },
  );
}

/**
 * The parts of a message whose ```a2ui fences the client reads, as it does
 * for a `generativeUI.renderer`. The markdown source of the root built the
 * surfaces of the fences, and lifted prose out of them. A fence renders the
 * blocks it created: nothing when it updates a surface of an earlier fence,
 * or writes to a named target.
 */
function clientFenceParts(
  runtime: GenerativeUIRuntime,
  threadId: string,
  content: string,
  messageId: string,
) {
  const source = getMarkdownSurfaceSource(runtime);
  const segments = splitA2UIMarkdown(content);
  return segments.flatMap<MessagePart>((segment, index) => {
    if (segment.type === "markdown") {
      return [{ kind: "markdown", key: `md-${index}`, text: segment.text }];
    }
    const blocks = source.getFenceBlocks(threadId, messageId, segment.index);
    return (blocks ?? []).map<MessagePart>((block, blockIndex) =>
      block.kind === "markdown"
        ? {
            kind: "markdown",
            key: `md-${index}-${blockIndex}`,
            text: block.markdown,
          }
        : block,
    );
  });
}

/**
 * Experimental. Renders an assistant message of the markdown transport.
 * Prose renders as markdown. In place of each UI fence (```a2ui, or
 * ```ui language="..."), it renders the surface that the runtime made for
 * that fence, in the chat wrapper. The runtime gives a fence its
 * `surface="<id>"` attribute as the surface id, or else the message id for
 * the first UI fence of a message and `<messageId>-1`, `<messageId>-2`, and
 * so on for the next ones. A fence renders nothing until its surface has a
 * root component.
 *
 * Use it inside `<CopilotKitProvider generativeUI={{ ui, transport: "markdown" }}>`.
 * `CopilotChatAssistantMessage` uses it there on its own.
 *
 * @example
 * ```tsx
 * <MarkdownSurfaces content={message.content} messageId={message.id} />
 * ```
 */
export function MarkdownSurfaces({
  content,
  messageId,
  isStreaming = false,
  ...markdownProps
}: MarkdownSurfacesProps) {
  const runtime = useRequiredGenerativeUIRuntime();
  const chatThreadId = useCopilotChatConfiguration()?.threadId;
  // Renders again when the manager changes: the markdown source changes the
  // fence blocks of a message when it gives the manager new surfaces.
  useManagerVersion(runtime);
  const Wrapper =
    useContext(GenerativeUIChatSlotContext) ?? DefaultMarkdownChatSurface;
  const threadId = chatThreadId ?? runtime.manager.getActiveThread();
  // With a renderer, the runtime leaves the fences to the client.
  const readsFences = runtime.renderer !== undefined;
  const runtimeParts = useMemo(
    () => (readsFences ? undefined : runtimeFenceParts(content, messageId)),
    [readsFences, content, messageId],
  );
  let parts = runtimeParts ?? [];
  if (readsFences && threadId) {
    parts = clientFenceParts(runtime, threadId, content, messageId);
  }

  return (
    <>
      {parts.map((part, index) => {
        const isLast = index === parts.length - 1;
        if (part.kind === "markdown") {
          return (
            <ProviderMarkdown
              key={part.key}
              {...markdownProps}
              content={part.text}
              isStreaming={isStreaming && isLast}
            />
          );
        }
        if (!threadId) return null;
        return (
          <ChatSurface
            key={part.surfaceId}
            runtime={runtime}
            threadId={threadId}
            surfaceId={part.surfaceId}
            Wrapper={Wrapper}
          />
        );
      })}
    </>
  );
}

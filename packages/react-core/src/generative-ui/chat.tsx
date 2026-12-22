import React, { createContext, useContext, useEffect } from "react";
import type { ComponentType, ReactNode } from "react";
import * as z from "zod";
import {
  GENERATIVE_UI_ACTIVITY_TYPE,
  GENERATIVE_UI_CHAT_TARGET,
  GENERATIVE_UI_FUNCTION_CALL_ACTIVITY_TYPE,
  GENERATIVE_UI_RENDER_TOOL,
} from "@copilotkit/shared";
import type {
  GenerativeUIRejectedOperation,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import type { ActivityMessageRenderProps } from "@copilotkit/core";
import {
  ɵa2uiSurfaceActivityRenderer,
  ɵisMessageFenceSurfaceId,
  ɵstandardUIActivityRenderer,
} from "@copilotkit/core/generative-ui";
import type { StandardUIActivityContent } from "@copilotkit/core/generative-ui";
import { isRecord } from "@copilotkit/shared/generative-ui";
// From ../context, not the provider module: the provider imports this file.
import { useCopilotKit } from "../context";
import { useCopilotChatConfiguration } from "../providers/CopilotChatConfigurationProvider";
import { defineToolCallRenderer } from "../types/defineToolCallRenderer";
import type { ReactActivityMessageRenderer } from "../types/react-activity-message-renderer";
import {
  GenerativeUISurfaceContentSchema,
  useGenerativeUIActivitySurface,
} from "./activity";
import { useGenerativeUIRuntime } from "./runtime-context";
import { SurfaceView } from "./SurfaceView";

export interface GenerativeUIChatSurfaceProps {
  surfaceId: string;
  isStreaming: boolean;
  /**
   * Set when operations from the latest render_ui call were rejected. The
   * message is user-facing; `error.cause` holds the same list as `rejected`.
   */
  error?: Error;
  /** Rejected operations from the latest render_ui call, with validator reasons. */
  rejected: GenerativeUIRejectedOperation[];
  children: ReactNode;
}

export const GenerativeUIChatSlotContext = createContext<
  ComponentType<GenerativeUIChatSurfaceProps> | undefined
>(undefined);

export function DefaultGenerativeUIChatCard({
  surfaceId,
  error,
  children,
}: GenerativeUIChatSurfaceProps) {
  return (
    <div
      data-generative-ui-chat-surface={surfaceId}
      className="cpk-generative-ui-chat-card"
    >
      {children}
      {error && (
        <div role="alert" className="cpk-generative-ui-chat-card-error">
          Part of this UI couldn't be shown.
        </div>
      )}
    </div>
  );
}

function GenerativeUIChatActivity({
  content,
  agent,
}: {
  content: GenerativeUISurfaceContent;
  agent: { threadId?: string; agentId?: string } | undefined;
}) {
  const runtime = useGenerativeUIRuntime();
  const threadId = useCopilotChatConfiguration()?.threadId ?? agent?.threadId;
  const Wrapper =
    useContext(GenerativeUIChatSlotContext) ?? DefaultGenerativeUIChatCard;
  // Custom wrappers get the detailed reasons (`rejected`, `error.cause`), and
  // client-side ones also reach `errorBoundary.onError`; the default card
  // shows a generic message.
  const { surface, rejected, error } = useGenerativeUIActivitySurface({
    runtime,
    threadId,
    agentId: agent?.agentId,
    content,
    target: GENERATIVE_UI_CHAT_TARGET,
  });
  if (!surface) return null;
  return (
    <Wrapper
      surfaceId={content.surfaceId}
      isStreaming={content.status === "streaming"}
      error={error}
      rejected={rejected}
    >
      {surface.failed ? null : <SurfaceView surface={surface} />}
    </Wrapper>
  );
}

export function createGenerativeUIActivityRenderer(): ReactActivityMessageRenderer<GenerativeUISurfaceContent> {
  return {
    activityType: GENERATIVE_UI_ACTIVITY_TYPE,
    content:
      GenerativeUISurfaceContentSchema as unknown as ReactActivityMessageRenderer<GenerativeUISurfaceContent>["content"],
    render:
      GenerativeUIChatActivity as ReactActivityMessageRenderer<GenerativeUISurfaceContent>["render"],
  };
}

/** True when the surface of `content` came from a render tool call. */
function hasToolCall(content: StandardUIActivityContent) {
  const { attribution } = content;
  return isRecord(attribution) && typeof attribution.toolCallId === "string";
}

/**
 * Draws the chat surface of a `standard-ui` activity. The session of the
 * root puts the surface into the manager; this component only reads it.
 * It draws nothing for a surface of another target (`GenerativeUISurface`
 * draws it), and, in the markdown transport, for the surface of a UI fence:
 * the markdown renderer draws that one inside its message.
 */
function StandardUIChatActivity({
  content,
  agent,
}: ActivityMessageRenderProps<StandardUIActivityContent>) {
  const runtime = useGenerativeUIRuntime();
  const threadId = useCopilotChatConfiguration()?.threadId ?? agent?.threadId;
  const Wrapper =
    useContext(GenerativeUIChatSlotContext) ?? DefaultGenerativeUIChatCard;
  const { surface, rejected, error } = useGenerativeUIActivitySurface({
    runtime,
    threadId,
    agentId: agent?.agentId,
    content: undefined,
    standardSurfaceId: content.surfaceId,
    target: GENERATIVE_UI_CHAT_TARGET,
  });
  if (!runtime || !surface) return null;
  const isMarkdownFence =
    runtime.transport === "markdown" &&
    !hasToolCall(content) &&
    ɵisMessageFenceSurfaceId(content.surfaceId, agent?.messages ?? []);
  if (isMarkdownFence) return null;
  return (
    <Wrapper
      surfaceId={content.surfaceId}
      isStreaming={surface.status === "streaming"}
      error={error}
      rejected={rejected}
    >
      {surface.failed ? null : <SurfaceView surface={surface} />}
    </Wrapper>
  );
}

/**
 * The chat renderer of `standard-ui` activities: one per surface that the
 * runtime makes. It draws the surface from the surface manager in the same
 * chat wrapper as a `generative-ui` surface.
 */
export function createStandardUIActivityRenderer(): ReactActivityMessageRenderer<StandardUIActivityContent> {
  return { ...ɵstandardUIActivityRenderer, render: StandardUIChatActivity };
}

/**
 * Shows nothing in the chat for an agent-called function. The root reads the
 * function-call activities from the messages and runs them. This renderer
 * only keeps a wildcard ("*") activity renderer from showing them.
 */
export function createGenerativeUIFunctionCallActivityRenderer(): ReactActivityMessageRenderer<unknown> {
  return {
    activityType: GENERATIVE_UI_FUNCTION_CALL_ACTIVITY_TYPE,
    content: z.unknown(),
    render: () => null,
  };
}

/**
 * Shows nothing in the chat for the `a2ui-surface` activity of a plain A2UI
 * agent: a `standard-ui` or `generative-ui-surface` activity draws its
 * surface (see `ɵa2uiSurfaceActivityRenderer`). It keeps a wildcard ("*")
 * activity renderer from showing the raw operations.
 */
export function createA2UISurfaceActivityRenderer(): ReactActivityMessageRenderer<unknown> {
  return { ...ɵa2uiSurfaceActivityRenderer, render: () => null };
}

/** Hides the raw `render_ui` tool call; the surface activity owns the UX. */
export function GenerativeUIToolCallRenderer(): null {
  const { copilotkit } = useCopilotKit();
  useEffect(() => {
    const renderer = defineToolCallRenderer({
      name: GENERATIVE_UI_RENDER_TOOL,
      args: z.any(),
      render: () => <></>,
    });
    // Built-in: app renderers win over it, and it goes when the feature does.
    return copilotkit.ɵaddBuiltInRenderToolCall(renderer);
  }, [copilotkit]);
  return null;
}

<script lang="ts">
/**
 * Experimental. The props of `MarkdownSurfaces`. Other attributes go to the
 * markdown renderer of each part of the prose, as its config.
 */
export interface MarkdownSurfacesProps {
  /** The text of the assistant message, complete or still streaming. */
  content: string;
  /** The id of the message. The fences of the message are found by it. */
  messageId: string;
  /** Whether the message is still streaming. Default false. */
  isStreaming?: boolean;
}
</script>

<script setup lang="ts">
/**
 * Experimental. Renders an assistant message of the markdown transport.
 * Prose renders as markdown, like the chat text. The runtime makes one
 * surface for each UI fence of the message (```a2ui, or
 * ```ui language="..."). In place of each fence:
 *
 * - a surface for the chat renders in the chat wrapper;
 * - a surface for a named target renders nothing here:
 *   `<GenerativeUISurface id>` renders it.
 *
 * With a `generativeUI.renderer`, the client reads the ```a2ui fences
 * itself (the root syncs them into the manager), and the renderer draws
 * their surfaces in the same places.
 *
 * Use it inside `<CopilotKitProvider :generativeUI="{ ui, transport: 'markdown' }">`.
 * `CopilotChatAssistantMessage` uses it there on its own.
 *
 * @example
 * ```vue
 * <MarkdownSurfaces :content="message.content" :message-id="message.id" />
 * ```
 */
import { computed } from "vue";
import { splitA2UIMarkdown } from "@copilotkit/core";
import {
  getMarkdownSurfaceSource,
  ɵsplitMessageFences,
} from "@copilotkit/core/generative-ui";
import type { ManagedSurface } from "@copilotkit/core/generative-ui";
import {
  GENERATIVE_UI_CHAT_TARGET,
  GENERATIVE_UI_ROOT_ID,
} from "@copilotkit/shared";
import type { GenerativeUIRejectedOperation } from "@copilotkit/shared";
import type { AnyGenerativeUI } from "@copilotkit/shared/generative-ui";
import { useCopilotChatConfiguration } from "../../providers/useCopilotChatConfiguration";
import { GenerativeUIChatSurfaceOutlet } from "../chat";
import { useManagerVersion } from "../hooks";
import { useRequiredGenerativeUIRuntime } from "../runtime-context";
import type { GenerativeUIRuntime } from "../runtime-context";
import DefaultMarkdownChatSurface from "./DefaultMarkdownChatSurface.vue";
import ProviderMarkdown from "./ProviderMarkdown.vue";

defineOptions({ name: "MarkdownSurfaces", inheritAttrs: false });
const props = withDefaults(defineProps<MarkdownSurfacesProps>(), {
  isStreaming: false,
});

type Part =
  | { kind: "markdown"; key: string; text: string }
  | {
      kind: "surface";
      key: string;
      surface: ManagedSurface;
      isStreaming: boolean;
      rejected: GenerativeUIRejectedOperation[];
    };

const runtime = useRequiredGenerativeUIRuntime();
const chat = useCopilotChatConfiguration();
const version = useManagerVersion(runtime);
const fences = computed(() =>
  ɵsplitMessageFences(props.content, props.messageId),
);

/**
 * The chat surface of a fence, or nothing: until the runtime made the
 * surface and it has its root component (so a half-streamed fence shows no
 * empty card), or when the surface is for a named target.
 */
function surfacePart(
  current: GenerativeUIRuntime,
  threadId: string,
  surfaceId: string,
) {
  // A surface whose createSurface was rejected shows only the error.
  const surface =
    current.manager.getSurface(threadId, surfaceId) ??
    current.manager.getFailedSurface(threadId, surfaceId);
  const root = surface?.model.componentsModel.get(GENERATIVE_UI_ROOT_ID);
  if (!surface || (!root && !surface.failed)) return undefined;
  if (surface.target !== GENERATIVE_UI_CHAT_TARGET) return undefined;
  const part: Part = {
    kind: "surface",
    key: surfaceId,
    surface,
    isStreaming: surface.status === "streaming",
    rejected: [...surface.serverRejected, ...surface.clientRejected],
  };
  return part;
}

/**
 * The parts of a message whose ```a2ui fences the client reads: each fence
 * gives the blocks of its latest sync, prose split off around a surface
 * included. Keys follow the surfaces, so a surface keeps its element when
 * prose splits off around it during streaming.
 */
function clientFenceParts(current: GenerativeUIRuntime, threadId: string) {
  // The engine types `ui` with function and class components. The source
  // never reads the components.
  const ui: AnyGenerativeUI = current.ui;
  const source = getMarkdownSurfaceSource({ manager: current.manager, ui });
  const result: Part[] = [];
  const segments = splitA2UIMarkdown(props.content);
  segments.forEach((segment, index) => {
    if (segment.type === "markdown") {
      result.push({ kind: "markdown", key: `md-${index}`, text: segment.text });
      return;
    }
    const blocks = source.getFenceBlocks(
      threadId,
      props.messageId,
      segment.index,
    );
    let surfaceCount = 0;
    for (const block of blocks ?? []) {
      if (block.kind === "markdown") {
        result.push({
          kind: "markdown",
          key: `md-${index}-${surfaceCount}`,
          text: block.markdown,
        });
        continue;
      }
      surfaceCount += 1;
      const part = surfacePart(current, threadId, block.surfaceId);
      if (part) result.push(part);
    }
  });
  return result;
}

const parts = computed(() => {
  void version.value;
  const current = runtime.value;
  const threadId = chat.value?.threadId ?? current.manager.getActiveThread();
  if (current.renderer && threadId) return clientFenceParts(current, threadId);
  const result: Part[] = [];
  fences.value.forEach((fence, index) => {
    if (fence.kind === "markdown") {
      result.push({ kind: "markdown", key: `md-${index}`, text: fence.text });
      return;
    }
    if (!threadId) return;
    const part = surfacePart(current, threadId, fence.surfaceId);
    if (part) result.push(part);
  });
  return result;
});
</script>

<template>
  <template v-for="(part, index) in parts" :key="part.key">
    <ProviderMarkdown
      v-if="part.kind === 'markdown'"
      v-bind="$attrs"
      :content="part.text"
      :is-streaming="isStreaming && index === parts.length - 1"
    />
    <GenerativeUIChatSurfaceOutlet
      v-else
      :surface="part.surface"
      :is-streaming="part.isStreaming"
      :rejected="part.rejected"
      :card="DefaultMarkdownChatSurface"
    />
  </template>
</template>

import {
  createElement,
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { HTMLAttributes, ReactElement } from "react";
import { basicCatalog } from "../catalogs/basic/catalog";
import { mountA2ui } from "../dom/mount";
import type { MountedA2ui, MountA2uiOptions } from "../dom/mount";
import type { ProcessableMessagePayload } from "../processing/message-processor";
import { a2uiInstructions } from "../text/instructions";

/** A chat message to read A2UI from. Only assistant messages with text count. */
export interface A2uiReply {
  readonly id: string;
  readonly role?: string;
  readonly content?: unknown;
}

/** Options for {@link useA2ui}. */
export interface UseA2uiOptions extends MountA2uiOptions {
  /**
   * The conversation, for example an agent's messages. The A2UI in the
   * ```a2ui fences of every assistant message renders as it streams.
   */
  messages?: readonly A2uiReply[];
}

/** What {@link useA2ui} returns. */
export interface UseA2ui {
  /** Put it on the element the surfaces render into, or use {@link A2uiSurfaces}. */
  ref: (element: HTMLElement | null) => void;
  /** Instructions for the agent: the fence format and the catalog's components. */
  instructions: string;
  /** Reads the A2UI of a text reply; call it again as the reply grows. */
  write: (replyId: string, text: string) => void;
  /** Processes A2UI messages that arrived as JSON. */
  process: (payload: ProcessableMessagePayload) => void;
  /** The mounted client, once the element is in the page. */
  client: MountedA2ui | undefined;
}

type Input =
  | { kind: "write"; replyId: string }
  | { kind: "process"; payload: ProcessableMessagePayload };

/**
 * Renders the A2UI an agent sends. Give it the conversation, or call `write`
 * and `process` yourself. Catalogs, components, styles and version are read
 * when the element mounts; the callbacks may change on every render.
 *
 * @example
 * ```tsx
 * const a2ui = useA2ui({
 *   messages: agent.messages,
 *   onAction: (message) => send(JSON.stringify(message)),
 * });
 * useAgentContext({ description: "A2UI", value: a2ui.instructions });
 * return <A2uiSurfaces a2ui={a2ui} />;
 * ```
 */
export function useA2ui(options: UseA2uiOptions = {}): UseA2ui {
  const latest = useRef(options);
  // Before refs attach, so a mount in `ref` reads this render's options.
  useInsertionEffect(() => {
    latest.current = options;
  });
  const [client, setClient] = useState<MountedA2ui>();
  const clientRef = useRef<MountedA2ui | undefined>(undefined);
  // Every input in order, so a remount (StrictMode, a moved element) renders
  // the same surfaces again. Each reply keeps only its latest text.
  const inputs = useRef<Input[]>([]);
  const texts = useRef(new Map<string, string>());

  // React calls this with null on unmount, which disposes the client. An
  // unmount effect would also run in StrictMode's simulated unmount, which
  // React 18 follows with no new ref call, so the client would stay gone.
  const ref = useCallback((element: HTMLElement | null) => {
    clientRef.current?.dispose();
    clientRef.current = undefined;
    if (element) {
      const next = mountA2ui(element, {
        ...latest.current,
        onAction: (message, dataModel) =>
          latest.current.onAction?.(message, dataModel),
        onError: (error) => latest.current.onError?.(error),
      });
      for (const input of inputs.current) {
        if (input.kind === "process") next.process(input.payload);
        else next.write(input.replyId, texts.current.get(input.replyId) ?? "");
      }
      clientRef.current = next;
    }
    setClient(clientRef.current);
  }, []);

  const write = useCallback((replyId: string, text: string) => {
    if (texts.current.get(replyId) === text) return;
    if (!texts.current.has(replyId)) {
      inputs.current.push({ kind: "write", replyId });
    }
    texts.current.set(replyId, text);
    clientRef.current?.write(replyId, text);
  }, []);

  const process = useCallback((payload: ProcessableMessagePayload) => {
    inputs.current.push({ kind: "process", payload });
    clientRef.current?.process(payload);
  }, []);

  const { messages } = options;
  useEffect(() => {
    for (const message of messages ?? []) {
      if (message.role === "assistant" && typeof message.content === "string") {
        write(message.id, message.content);
      }
    }
  });

  const instructions = useMemo(() => {
    const catalog = latest.current.catalogs?.[0] ?? basicCatalog;
    return a2uiInstructions(catalog, { version: latest.current.version });
  }, []);

  return { ref, instructions, write, process, client };
}

/** Props of {@link A2uiSurfaces}. */
export interface A2uiSurfacesProps extends HTMLAttributes<HTMLDivElement> {
  /** The result of {@link useA2ui}. */
  a2ui: UseA2ui;
}

/** The element the surfaces of {@link useA2ui} render into. */
export function A2uiSurfaces({
  a2ui,
  ...props
}: A2uiSurfacesProps): ReactElement {
  return createElement("div", { ...props, ref: a2ui.ref });
}

/** Props of {@link A2uiClient}: the options of {@link useA2ui} and the element's attributes. */
export interface A2uiClientProps
  extends UseA2uiOptions, Omit<HTMLAttributes<HTMLDivElement>, "onError"> {}

/**
 * Renders the A2UI in a conversation. Give it the messages and an `onAction`
 * that sends each action to the agent. Send `a2uiInstructions()` to the agent
 * so it knows how to answer. For `write`, `process` or the instructions of
 * your own catalogs, use {@link useA2ui}.
 *
 * @example
 * ```tsx
 * <A2uiClient
 *   messages={agent.messages}
 *   onAction={(message) => send(JSON.stringify(message))}
 * />
 * ```
 */
export function A2uiClient({
  messages,
  catalogs,
  components,
  styles,
  version,
  onAction,
  onError,
  ...props
}: A2uiClientProps): ReactElement {
  const a2ui = useA2ui({
    messages,
    catalogs,
    components,
    styles,
    version,
    onAction,
    onError,
  });
  return createElement(A2uiSurfaces, { ...props, a2ui });
}

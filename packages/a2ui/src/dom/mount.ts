import type { Catalog } from "../catalog/catalog";
import { basicCatalog, basicCatalogV09 } from "../catalogs/basic/catalog";
import { MessageProcessor } from "../processing/message-processor";
import type { ProcessableMessagePayload } from "../processing/message-processor";
import type { ActionMessage, ClientDataModel } from "../processing/outbound";
import type { A2uiErrorPayload } from "../state/surface-model";
import { createA2uiTextReader } from "../text/fences";
import { a2uiInstructions } from "../text/instructions";
import type { ProtocolVersion } from "../types";
import { basicDomCatalog, injectBasicCatalogStyles } from "./basic-catalog";
import { renderSurface } from "./renderer";
import type { DomCatalog } from "./renderer";

/** Options for {@link mountA2ui}. */
export interface MountA2uiOptions {
  /**
   * The catalogs surfaces can use. Defaults to the basic catalog, v1.0 and
   * v0.9. The first one is the catalog of {@link MountedA2ui.instructions}.
   */
  catalogs?: readonly Catalog[];
  /** The DOM renderers, by component type. Defaults to `basicDomCatalog`. */
  components?: DomCatalog;
  /**
   * Called with each user action, as the message to send to the agent, and
   * the client data model of the surfaces that asked for it.
   */
  onAction?: (message: ActionMessage, dataModel?: ClientDataModel) => void;
  /** Called with each error: bad messages, bad JSON lines, render errors. */
  onError?: (error: A2uiErrorPayload) => void;
  /** Adds the basic catalog's styles to the document. Defaults to `true`. */
  styles?: boolean;
  /** The A2UI version that {@link MountedA2ui.instructions} teach. Defaults to `"v1.0"`. */
  version?: ProtocolVersion;
}

/** A mounted A2UI client. Every surface renders in its own element. */
export interface MountedA2ui {
  /** The message processor, for anything the client does not cover. */
  readonly processor: MessageProcessor;
  /** Instructions for the agent: the fence format and the catalog's components. */
  readonly instructions: string;
  /** Processes A2UI messages that arrived as JSON. */
  process(payload: ProcessableMessagePayload): void;
  /**
   * Processes the A2UI messages in the ```a2ui fences of a text reply. Call
   * it with the whole reply each time it grows; each line runs once.
   *
   * @param replyId - A stable id of the reply, such as its message id.
   * @param text - The whole reply so far.
   */
  write(replyId: string, text: string): void;
  /** Removes every surface and stops the client. */
  dispose(): void;
}

/**
 * Renders the A2UI an agent sends into `container`. It creates the message
 * processor, gives each surface its own element in the order the surfaces
 * are created, removes a surface's element when the agent deletes it, and
 * reads A2UI out of streaming text replies.
 *
 * @param container - The element the surfaces render into.
 * @param options - Catalogs, renderers and the callbacks.
 *
 * @example
 * ```ts
 * const client = mountA2ui(document.querySelector("#ui")!, {
 *   onAction: (message) => sendToAgent(JSON.stringify(message)),
 * });
 * client.write(reply.id, reply.text); // as the reply streams
 * ```
 */
export function mountA2ui(
  container: HTMLElement,
  options: MountA2uiOptions = {},
): MountedA2ui {
  const doc = container.ownerDocument;
  const catalogs = options.catalogs ?? [basicCatalog, basicCatalogV09];
  const components = options.components ?? basicDomCatalog;
  if (options.styles !== false) injectBasicCatalogStyles(doc);
  const processor = new MessageProcessor(catalogs, undefined, {
    outboundListener: (message, dataModel) => {
      if ("action" in message) options.onAction?.(message, dataModel);
    },
  });
  const rendered = new Map<
    string,
    { element: HTMLElement; view: { dispose(): void } }
  >();
  const subscriptions = [
    processor.onSurfaceCreated((surface) => {
      const element = doc.createElement("div");
      element.className = "a2ui-client-surface";
      container.append(element);
      const view = renderSurface(surface, element, { components });
      rendered.set(surface.id, { element, view });
    }),
    processor.onSurfaceDeleted((id) => {
      const surface = rendered.get(id);
      surface?.view.dispose();
      surface?.element.remove();
      rendered.delete(id);
    }),
    processor.model.onError.subscribe((error) => options.onError?.(error)),
  ];
  const reader = createA2uiTextReader();
  const firstCatalog = catalogs[0];
  const instructions = firstCatalog
    ? a2uiInstructions(firstCatalog, { version: options.version })
    : "";

  return {
    processor,
    instructions,
    process: (payload) => processor.processMessages(payload),
    write(replyId, text) {
      const { messages, errors } = reader.read(replyId, text);
      for (const { line, message } of errors) {
        options.onError?.({
          code: "INVALID_JSON",
          message: `${message}: ${line.slice(0, 200)}`,
        });
      }
      for (const message of messages) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- processMessages checks every message and reports the bad ones
        processor.processMessages(message as ProcessableMessagePayload);
      }
    },
    dispose() {
      for (const subscription of subscriptions) subscription.unsubscribe();
      for (const { element, view } of rendered.values()) {
        view.dispose();
        element.remove();
      }
      rendered.clear();
      processor.dispose();
    },
  };
}

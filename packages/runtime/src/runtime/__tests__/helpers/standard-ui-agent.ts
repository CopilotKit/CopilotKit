// Test helpers for the Standard UI middleware: a scripted agent, the
// generative UI envelope of a run, and the events of a `render_ui` call.
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { from } from "rxjs";
import type { Observable } from "rxjs";
import type {
  CopilotKitUIEnvelope,
  GenerativeUIComponentManifest,
} from "@copilotkit/shared";

/** An agent that records its last input and emits its script. */
export class ScriptedAgent extends AbstractAgent {
  lastInput?: RunAgentInput;
  constructor(private readonly script: BaseEvent[]) {
    super();
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    this.lastInput = input;
    return from(this.script);
  }
}

type Extensions = CopilotKitUIEnvelope["metadata"]["extensions"];

/** The catalog of an envelope: its id and its components. */
export interface EnvelopeCatalog {
  catalogId: string;
  components: Record<string, GenerativeUIComponentManifest>;
}

/** The catalog `shop`, with one component: `ProductCard({ name })`. */
const shopCatalog: EnvelopeCatalog = {
  catalogId: "shop",
  components: {
    ProductCard: {
      description: "A product",
      props: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
  },
};

/**
 * The forwardedProps of a run with a generative UI envelope: the tool
 * transport, the chat target and the `shop` catalog, unless given.
 */
export function uiProps(
  options: {
    extensions?: Partial<Extensions>;
    catalog?: EnvelopeCatalog;
  } = {},
) {
  const { catalogId, components } = options.catalog ?? shopCatalog;
  const envelope: CopilotKitUIEnvelope = {
    "1.0": {
      supportedCatalogIds: [catalogId],
      inlineCatalogs: [
        { catalogId, protocolVersion: "1.0", components, functions: {} },
      ],
    },
    metadata: {
      extensions: {
        copilotkit_format: 3,
        copilotkit_transport: "tool",
        copilotkit_targets: [{ id: "chat", kind: "chat" }],
        copilotkit_surfaces: {},
        copilotkit_contextSent: false,
        ...options.extensions,
      },
    },
  };
  return { copilotkit: { ui: envelope } };
}

/** `text` cut into parts of `size` characters. */
export function chunk(text: string, size: number) {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += size)
    parts.push(text.slice(i, i + size));
  return parts;
}

/** The events of one `render_ui` call whose args are `text`, streamed. */
export function renderCall(text: string, toolCallId = "call-1"): BaseEvent[] {
  return [
    {
      type: EventType.TOOL_CALL_START,
      toolCallId,
      toolCallName: "render_ui",
      parentMessageId: "msg-1",
    },
    ...chunk(text, 7).map((delta) => ({
      type: EventType.TOOL_CALL_ARGS,
      toolCallId,
      delta,
    })),
    { type: EventType.TOOL_CALL_END, toolCallId },
  ];
}
